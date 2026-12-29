import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, getModelFromCatalog, type AgentConfig, type Message } from "../src/index.ts";
import type { HookContext } from "../src/types/agent.ts";
import { loadSessionDir, sessionDirFor } from "../src/session/store.ts";
import { clearInteractionChains } from "../src/providers/google.ts";
import { sseFrame } from "./helpers.ts";

// Hooks see how full the context is (the last request's input tokens, the model's window), and `beforeRequest` may
// return `{ history }` to replace the saved conversation: the primitives a "compact at 80%" policy is written with.
const roots: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "accel-history-"));
  roots.push(d);
  return d;
};
afterEach(() => {
  clearInteractionChains();
  while (roots.length) fs.rmSync(roots.pop() as string, { recursive: true, force: true });
});
const settle = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const usage = { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 };
// A chat reply that answers the last user message, streamed when the request asks for it.
const answer = (body: any): Response => {
  const users = body.messages.filter((m: any) => m.role === "user");
  const content = `re: ${users.at(-1)?.content}`;
  return body.stream
    ? new Response(
        sseFrame({ id: "r", choices: [{ delta: { content } }] }) + sseFrame({ id: "r", choices: [{ delta: {}, finish_reason: "stop" }], usage }) + "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } }
      )
    : new Response(JSON.stringify({ id: "r", choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage }), { status: 200 });
};
const chatAgent = (bodies: any[], extra: Partial<AgentConfig> = {}, handler: (body: any) => Promise<Response> | Response = answer) =>
  new Agent({
    model: "groq/m",
    apiKey: "k",
    baseUrl: "https://x.test/v1",
    runRetries: 0,
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      return handler(body);
    }) as unknown as typeof fetch,
    ...extra,
  });
const sent = (body: any): string[] => body.messages.filter((m: any) => m.role !== "system").map((m: any) => `${m.role}: ${m.content}`);
const summary: Message = { role: "user", content: "summary of what came before" };
// A message's text (an assistant answer is stored as text parts).
const textOf = (m: Message): string =>
  typeof m.content === "string" ? m.content : (m.content as Array<{ type: string; text?: string }>).map((p) => p.text ?? "").join("");

describe("hooks see how full the context is", () => {
  it("ctx.inputTokens is the last request's input, also across runs; ctx.contextWindow comes from the catalog", async () => {
    const steps = (calls: boolean) =>
      calls
        ? [{ type: "function_call", id: "call_1", name: "lookup", arguments: {} }]
        : [{ type: "model_output", content: [{ type: "text", text: "done" }] }];
    let n = 0;
    const fetch = (async () => {
      n++;
      const input = [7, 11, 13][n - 1];
      return new Response(
        JSON.stringify({
          id: `v1_${n}`,
          object: "interaction",
          status: n === 1 ? "requires_action" : "completed",
          steps: steps(n === 1),
          usage: { total_tokens: input! + 1, total_input_tokens: input, total_output_tokens: 1 },
        }),
        { status: 200 }
      );
    }) as unknown as typeof globalThis.fetch;
    const seen: Array<Pick<HookContext, "inputTokens" | "contextWindow" | "turn">> = [];
    const yielded: Array<number | undefined> = [];
    const { tool } = await import("../src/index.ts");
    const { z } = await import("zod");
    const agent = new Agent({
      model: "google/gemini-3.5-flash-lite",
      apiKey: "k",
      fetch,
      tools: { lookup: tool({ description: "d", input: z.object({}), execute: () => "x" }) },
      hooks: {
        beforeRequest: (_m, ctx) => {
          seen.push({ inputTokens: ctx.inputTokens, contextWindow: ctx.contextWindow, turn: ctx.turn });
        },
        onYield: (_t, ctx) => {
          yielded.push(ctx.inputTokens);
        },
      },
    });
    await agent.run("first");
    await agent.run("second");
    const window = getModelFromCatalog("google", "gemini-3.5-flash-lite")?.contextWindow;
    expect(window).toBeGreaterThan(0);
    expect(seen).toEqual([
      { inputTokens: undefined, contextWindow: window, turn: 1 },
      { inputTokens: 7, contextWindow: window, turn: 2 },
      { inputTokens: 11, contextWindow: window, turn: 1 }, // the next run starts from the last request of the one before
    ]);
    expect(yielded).toEqual([11, 13]);
  });
});

for (const mode of ["run", "stream"] as const) {
  const start = (agent: Agent, prompt: string) => (mode === "run" ? agent.run(prompt) : agent.stream(prompt).result());

  describe(`beforeRequest returning { history } (${mode}())`, () => {
    it("replaces the saved conversation, sends it, and moves the run marks with it", async () => {
      const root = tmp();
      const bodies: any[] = [];
      const agent = chatAgent(bodies, {
        persist: { dir: root },
        hooks: {
          // Compact once, before run two: a summary plus the newest message (run two's prompt, the same object).
          beforeRequest: (messages) => (messages.length > 2 ? { history: [summary, messages.at(-1)!] } : undefined),
        },
      });
      await start(agent, "one");
      await start(agent, "two");
      await settle();
      expect(sent(bodies[1])).toEqual(["user: summary of what came before", "user: two"]);
      const now = ["user: summary of what came before", "user: two", "assistant: re: two"];
      expect(agent.context.messages.map((m) => `${m.role}: ${textOf(m)}`)).toEqual(now);
      const saved = loadSessionDir(sessionDirFor(root, agent.sessionId))!.session;
      expect(saved.messages.map((m) => `${m.role}: ${textOf(m)}`)).toEqual(now);
      // Run one left nothing behind, so its turn is gone; run two starts at its prompt, now at index 1.
      expect(agent.runMarks.map((m) => [m.i, m.end])).toEqual([[1, "done"]]);
      expect(saved.runs!.map((m) => [m.i, m.end])).toEqual([[1, "done"]]);
      expect(
        agent.runMarks
          .filter((m) => m.end === "done" || m.end === "stopped")
          .map((m) => textOf(agent.context.messages[m.i]!))
      ).toEqual(["two"]);
    });
  });
}

for (const mode of ["run", "stream"] as const) {
  describe(`a run that fails after beforeRequest trimmed the history (${mode}())`, () => {
    it("gets its history back, with every earlier run's record where it was", async () => {
      const root = tmp();
      let n = 0;
      const agent = chatAgent(
        [],
        {
          persist: { dir: root },
          hooks: { beforeRequest: (messages) => (messages.length > 2 ? { history: [summary, messages.at(-1)!] } : undefined) },
        },
        (body) => (++n === 1 ? answer(body) : new Response('{"error":{"message":"no"}}', { status: 400 }))
      );
      const start = (prompt: string) => (mode === "run" ? agent.run(prompt) : agent.stream(prompt).result());
      await start("one");
      const first = agent.runMarks[0]!.timing;
      await expect(start("two")).rejects.toThrow("400");
      await settle();
      expect(agent.context.messages.map((m) => `${m.role}: ${textOf(m)}`)).toEqual(["user: one", "assistant: re: one", "user: two"]);
      expect(agent.runMarks.map((m) => m.i)).toEqual([0, 2]);
      expect(agent.runMarks[0]!.timing).toBe(first!);
      const saved = loadSessionDir(sessionDirFor(root, agent.sessionId))!.session;
      expect(saved.runs!.map((m) => m.i)).toEqual([0, 2]);
      await agent.close();
    });
  });
}

describe("beforeRequest returning { history }", () => {
  it("with messages too: the history is saved, the messages are what this turn sends", async () => {
    const bodies: any[] = [];
    const agent = chatAgent(bodies, {
      hooks: { beforeRequest: (messages) => ({ history: [summary, ...messages], messages: [{ role: "user", content: "only this" }] }) },
    });
    await agent.run("hi");
    expect(sent(bodies[0])).toEqual(["user: only this"]);
    expect(agent.context.messages.map(textOf)).toEqual(["summary of what came before", "hi", "re: only this"]);
  });

  it("a history that is not a list of messages fails the run", async () => {
    const agent = chatAgent([], { hooks: { beforeRequest: () => ({ history: [{ role: "robot", content: 1 }] as never }) } });
    const err = await agent.run("hi").then(
      () => undefined,
      (e: Error) => e
    );
    expect([err?.name, String(err?.message)]).toEqual(["ConfigError", expect.stringContaining("history")]);
  });

  it("keeps tool calls and results paired: a result whose call was cut away is dropped", async () => {
    const bodies: any[] = [];
    const orphan: Message = { role: "tool", name: "t", content: [{ type: "tool_result", id: "gone", name: "t", result: "x" }] };
    const agent = chatAgent(bodies, { hooks: { beforeRequest: (messages) => ({ history: [orphan, ...messages] }) } });
    await agent.run("hi");
    expect(bodies[0].messages.some((m: any) => m.role === "tool")).toBe(false);
    expect(agent.context.messages.some((m) => m.role === "tool")).toBe(false);
  });

  it("keeps the running run's mark, at the start, when nothing of it is left", async () => {
    const agent = chatAgent([], { hooks: { beforeRequest: () => ({ history: [summary] }) } });
    await agent.run("hi");
    expect(agent.runMarks.map((m) => [m.i, m.end])).toEqual([[0, "done"]]);
    expect(agent.context.messages.map(textOf)).toEqual(["summary of what came before", "re: summary of what came before"]);
  });

  it("is saved before the model answers", async () => {
    const root = tmp();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const agent = chatAgent([], { persist: { dir: root }, hooks: { beforeRequest: () => ({ history: [summary] }) } }, async (body) => {
      await gate;
      return answer(body);
    });
    const run = agent.run("hi");
    await settle();
    const saved = loadSessionDir(sessionDirFor(root, agent.sessionId))!.session.messages;
    expect(saved.map((m) => m.content)).toEqual(["summary of what came before"]);
    open();
    await run;
  });

  it("enforces fileAccess.roots on messages and history returned by beforeRequest", async () => {
    const { SecurityPolicyError } = await import("../src/types/errors.ts");
    const bodies: any[] = [];
    const badMsg: Message = { role: "user", content: [{ type: "image", image: "/etc/hostname" }] };
    const a1 = chatAgent(bodies, {
      fileAccess: { roots: [] },
      hooks: { beforeRequest: () => ({ messages: [badMsg] }) },
    });
    await expect(a1.run("hi")).rejects.toBeInstanceOf(SecurityPolicyError);
    expect(bodies).toHaveLength(0);

    const a2 = chatAgent(bodies, {
      fileAccess: { roots: [] },
      hooks: { beforeRequest: () => ({ history: [badMsg] }) },
    });
    await expect(a2.run("hi")).rejects.toBeInstanceOf(SecurityPolicyError);
    expect(bodies).toHaveLength(0);
    expect(a2.context.messages.every((m) => typeof m.content === "string")).toBe(true);
  });
});
