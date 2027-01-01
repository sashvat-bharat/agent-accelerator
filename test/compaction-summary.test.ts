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
});
