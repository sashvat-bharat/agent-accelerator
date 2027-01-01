import { describe, it, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildSessionData,
  serializeSession,
  deserializeSession,
  loadSessionDir,
} from "../src/session/store.ts";
import { SessionJournal } from "../src/session/journal.ts";
import { AgentContext } from "../src/agent/context.ts";
import { isContextTooLongError, runCompactionTurn } from "../src/agent/compaction.ts";
import { runAgentLoop } from "../src/agent/loop.ts";
import { ProviderError } from "../src/types/errors.ts";
import type { Message } from "../src/types/message.ts";
import type { Provider, ProviderGenerateResult } from "../src/types/model.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("session summary breakpoint persistence", () => {
  it("round-trips summary in version 1 snapshots and omits invalid values", () => {
    const summary = { upTo: 2, text: "Key facts: user wants v1.9.4.", at: 1_700_000_000_000 };
    const snap = buildSessionData({
      sessionId: "s-comp-1",
      modelStringOrSpec: "google/gemini-3.5-flash-lite",
      context: {
        systemPrompt: "Be helpful.",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
          { role: "user", content: "next" },
        ],
      },
      summary,
    });
    expect(snap.version).toBe(1);
    expect(snap.summary).toEqual(summary);

    const parsed = deserializeSession(serializeSession(snap));
    expect(parsed?.version).toBe(1);
    expect(parsed?.summary).toEqual(summary);

    const bad = deserializeSession(
      JSON.stringify({ ...snap, summary: { upTo: -1, text: "bad", at: 10 } })
    );
    expect(bad?.summary).toBeUndefined();
  });

  it("replays summary updates and clears through journal meta records", () => {
    const dir = makeTempDir("aa-comp-journal-");
    try {
      const live: {
        sessionId: string;
        modelStringOrSpec: string;
        context: { systemPrompt: string; messages: Array<{ role: "user" | "assistant"; content: string }> };
        summary?: { upTo: number; text: string; at: number };
      } = {
        sessionId: "s-comp-2",
        modelStringOrSpec: "google/gemini-3.5-flash-lite",
        context: {
          systemPrompt: "Be helpful.",
          messages: [
            { role: "user", content: "m0" },
            { role: "assistant", content: "m1" },
          ],
        },
      };
      const journal = new SessionJournal(dir);
      journal.sync(live);

      live.summary = { upTo: 2, text: "Summary at 2.", at: 1234 };
      journal.sync(live);
      const afterSet = loadSessionDir(dir);
      expect(afterSet?.session.summary).toEqual({ upTo: 2, text: "Summary at 2.", at: 1234 });

      live.summary = undefined;
      journal.sync(live);
      const afterClear = loadSessionDir(dir);
      expect(afterClear?.session.summary).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("slices requests from summary breakpoint and clears on rollback past upTo", () => {
    const ctx = new AgentContext("sys");
    ctx.addUserMessage("turn 1");
    ctx.addAssistantMessage("reply 1");
    ctx.addUserMessage("turn 2");
    ctx.addAssistantMessage("reply 2");

    const before = ctx.checkpoint();
    ctx.summary = { upTo: 2, text: "Turn 1 summary.", at: 100 };
    const sliced = ctx.messagesForRequest();
    expect(sliced).toHaveLength(3);
    expect(sliced[0]).toEqual({
      role: "user",
      content: "[Compacted Conversation Summary]\nTurn 1 summary.",
    });
    expect(sliced[1]).toEqual(ctx.messages[2]);
    expect(sliced[2]).toEqual(ctx.messages[3]);

    // Rolling back to before the breakpoint drops the summary automatically.
    ctx.rollback(before);
    expect(ctx.summary).toBeUndefined();
    expect(ctx.messagesForRequest()).toBe(ctx.messages);

    // Manually invalidating when messages shrink drops summary.
    ctx.summary = { upTo: 10, text: "Too far.", at: 200 };
    ctx.clearSummaryIfInvalid();
    expect(ctx.summary).toBeUndefined();
  });

  it("recognizes provider context-too-long errors accurately", () => {
    expect(isContextTooLongError(new ProviderError("prompt is too long: 210000 tokens", { status: 400 }))).toBe(true);
    expect(isContextTooLongError({ status: 400, code: "context_length_exceeded", message: "bad" })).toBe(true);
    expect(isContextTooLongError(new ProviderError("rate limited", { status: 429 }))).toBe(false);
  });

  it("runs crash-safe in-session compaction without mutating context.messages and resets chain", async () => {
    const calls: Array<{ messages: Message[]; toolChoice?: unknown }> = [];
    const mockProvider: Provider = {
      id: "google",
      name: "Google",
      models: [],
      getModel: () => undefined,
      async generate(_modelId, req, opts): Promise<ProviderGenerateResult> {
        calls.push({ messages: req.messages, toolChoice: opts?.toolChoice });
        return {
          text: "Compacted facts: X=42.",
          finishReason: "stop",
          model: "gemini-3.5-flash-lite",
          provider: "google",
          raw: {
  request: { url: "https://example.test", method: "POST", headers: {}, body: {} },
  response: { status: 200, statusText: "OK", headers: {}, body: {} },
},
          durationMs: 1,
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        };
      },
      stream() {
        throw new Error("unused");
      },
    };

    const ctx = new AgentContext("System prompt.");
    ctx.addUserMessage("First task");
    ctx.addAssistantMessage("Working on it");
    ctx.lastInputTokens = 95_000;

    let persisted = 0;
    const outcome = await runCompactionTurn({
      context: ctx,
      target: {
        provider: mockProvider,
        modelId: "gemini-3.5-flash-lite",
        options: { sessionId: "sess-comp-test", stateKey: "sess-comp-test" },
        sameModel: true,
      },
      onPersist: () => {
        persisted++;
      },
    });

    expect(outcome?.upTo).toBe(2);
    expect(outcome?.text).toBe("Compacted facts: X=42.");
    expect(persisted).toBe(1);
    // Compaction prompt must NEVER be pushed into context.messages (crash-safe).
    expect(ctx.messages).toHaveLength(2);
    expect(ctx.lastInputTokens).toBeUndefined();
    expect(calls[0]?.toolChoice).toBe("none");
    // Earlier messages are NOT stripped before sending the compaction turn (KV cache hit).
    expect(calls[0]?.messages).toHaveLength(3);
    expect(calls[0]?.messages[0]?.content).toBe("First task");
    expect(calls[0]?.messages[1]?.content).toEqual([{ type: "text", text: "Working on it", thoughtSignature: undefined }]);
    expect(String(calls[0]?.messages[2]?.content)).toContain("[Context Compaction]");
    // Next turn request sends only the summary plus any new messages after upTo.
    ctx.addUserMessage("Continue");
    const nextWire = ctx.messagesForRequest();
    expect(nextWire).toHaveLength(2);
    expect(nextWire[0]?.content).toBe("[Compacted Conversation Summary]\nCompacted facts: X=42.");
    expect(nextWire[1]?.content).toBe("Continue");
  });

  it("compacts once and retries when a provider returns context-too-long", async () => {
    let callCount = 0;
    const mockProvider: Provider = {
      id: "openai",
      name: "OpenAI",
      models: [],
      getModel: () => undefined,
      async generate(_modelId, req, opts): Promise<ProviderGenerateResult> {
        callCount++;
        if (callCount === 1) {
          throw new ProviderError("This model's maximum context length is 128000 tokens.", { status: 400 });
        }
        if (callCount === 2 && opts?.toolChoice === "none") {
          return {
            text: "Short summary after overflow.",
            finishReason: "stop",
            model: "gpt-5",
            provider: "openai",
            raw: {
  request: { url: "https://example.test", method: "POST", headers: {}, body: {} },
  response: { status: 200, statusText: "OK", headers: {}, body: {} },
},
            durationMs: 1,
            usage: { inputTokens: 1000, outputTokens: 50, totalTokens: 1050 },
          };
        }
        expect(req.messages[0]?.content).toBe("[Compacted Conversation Summary]\nShort summary after overflow.");
        return {
          text: "Recovered cleanly.",
          finishReason: "stop",
          model: "gpt-5",
          provider: "openai",
          raw: {
  request: { url: "https://example.test", method: "POST", headers: {}, body: {} },
  response: { status: 200, statusText: "OK", headers: {}, body: {} },
},
          durationMs: 1,
          usage: { inputTokens: 200, outputTokens: 10, totalTokens: 210 },
        };
      },
      stream() {
        throw new Error("unused");
      },
    };

    const ctx = new AgentContext("System.");
    ctx.addUserMessage("Long conversation");
    const res = await runAgentLoop({
      provider: mockProvider,
      modelId: "gpt-5",
      context: ctx,
      tools: {},
      options: { sessionId: "sess-overflow" },
      compaction: {
        resolved: { contextWindow: 128_000, triggerTokens: 115_200, source: "default" },
        target: {
          provider: mockProvider,
          modelId: "gpt-5",
          options: { sessionId: "sess-overflow" },
          sameModel: true,
        },
      },
    });
    expect(callCount).toBe(3);
    expect(res.text).toBe("Recovered cleanly.");
    expect(ctx.summary?.text).toBe("Short summary after overflow.");
  });
});
