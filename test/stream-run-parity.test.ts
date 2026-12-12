import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { Agent, tool, type AgentConfig } from "../src/index.ts";
import { sseFrame } from "./helpers.ts";

// stream() makes the same checks as run() and reports an abort the same way: a token limit passed by a worker's tokens
// stops before another paid turn, an abort on the last turn fails the run, and an abort carries all of the progress.
const reply = (stream: boolean, message: Record<string, unknown>, finish: string, total = 4): Response => {
  const usage = { prompt_tokens: total - 1, completion_tokens: 1, total_tokens: total };
  if (!stream)
    return new Response(JSON.stringify({ id: "r", choices: [{ message: { role: "assistant", ...message }, finish_reason: finish }], usage }), {
      status: 200,
    });
  const delta = message.tool_calls
    ? { tool_calls: (message.tool_calls as Record<string, unknown>[]).map((c, index) => ({ index, ...c })) }
    : { content: message.content };
  return new Response(
    sseFrame({ id: "r", choices: [{ delta }] }) + sseFrame({ id: "r", choices: [{ delta: {}, finish_reason: finish }], usage }) + "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
};
const call = (name: string, args: Record<string, unknown>) => ({
  content: null,
  tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }],
});
type Handler = (body: any, signal: AbortSignal | undefined) => Promise<Response> | Response;
const fetchOf = (handler: Handler) =>
  (async (_url: string, init: RequestInit) => handler(JSON.parse(String(init.body)), init.signal ?? undefined)) as unknown as typeof fetch;
const agentWith = (handler: Handler, extra: Partial<AgentConfig> = {}) =>
  new Agent({ model: "groq/p", apiKey: "k", baseUrl: "https://x.test/v1", fetch: fetchOf(handler), runRetries: 0, ...extra });
// What a run settled with: its error (never awaited through a bun matcher).
const failure = (p: Promise<unknown>): Promise<any> => p.then(() => undefined, (e: unknown) => e);
const hasToolResult = (body: any) => body.messages.some((m: any) => m.role === "tool");
const lookup = (execute: () => unknown = () => "found") => tool({ name: "lookup", description: "d", input: z.object({}), execute });

for (const mode of ["run", "stream"] as const) {
  const start = (agent: Agent, prompt: string, options?: Record<string, unknown>) =>
    mode === "run" ? agent.run(prompt, options) : agent.stream(prompt, options).result();

  describe(`${mode}()`, () => {
    it("a worker's tokens past limits.maxTotalTokens stop the run before another paid turn", async () => {
      let parentTurns = 0;
      const handler: Handler = (body) => {
        if (body.model === "w") return reply(body.stream === true, { content: "worker done" }, "stop", 1000);
        parentTurns++;
        return hasToolResult(body)
          ? reply(body.stream === true, { content: "done" }, "stop")
          : reply(body.stream === true, call("helper", { task: "dig" }), "tool_calls");
      };
      const helper = new Agent({ name: "helper", description: "d", model: "groq/w", apiKey: "k", baseUrl: "https://x.test/v1", fetch: fetchOf(handler) });
      const { buildAgentTools } = await import("../src/agent/delegation.ts");
      const err = await failure(start(agentWith(handler, { tools: buildAgentTools([helper]), limits: { maxTotalTokens: 500 } }), "go"));
      expect(String(err?.message)).toContain("limits.maxTotalTokens");
      expect(parentTurns).toBe(1); // no second parent turn was paid for
    });

    it("an abort during the last turn's callbacks fails the run", async () => {
      const ac = new AbortController();
      const handler: Handler = (body) => reply(body.stream === true, call("lookup", {}), "tool_calls");
      const err = await failure(
        start(agentWith(handler, { tools: { lookup: lookup() }, maxTurns: 1 }), "go", { signal: ac.signal, onTurn: () => ac.abort() })
      );
      expect(err?.name).toBe("AbortError");
    });

    it("an abort right after a tool batch carries all of the run's progress", async () => {
      const ac = new AbortController();
      const handler: Handler = (body) =>
        hasToolResult(body) ? reply(body.stream === true, { content: "done" }, "stop") : reply(body.stream === true, call("lookup", {}), "tool_calls");
      const tools = { lookup: lookup(() => (ac.abort(), "found")) };
      const err = await failure(start(agentWith(handler, { tools }), "go", { signal: ac.signal }));
      expect(err?.name).toBe("AbortError");
      const p = err.partial;
      // The executor races the abort, so the call's result says it was aborted.
      expect([p.turns, p.usage.totalTokens, p.toolCalls.map((c: any) => c.name), p.toolResults.map((r: any) => [r.name, r.isError])]).toEqual([
        1,
        4,
        ["lookup"],
        [["lookup", true]],
      ]);
      expect("cost" in p && Array.isArray(p.subagents)).toBe(true);
    });

    it("an abort the provider reports with another error still carries the progress and its reason", async () => {
      const ac = new AbortController();
      const handler: Handler = (body, signal) => {
        if (!hasToolResult(body)) return reply(body.stream === true, call("lookup", {}), "tool_calls");
        // The second model call hangs until the abort, then rejects with its reason, as fetch does.
        setTimeout(() => ac.abort(new Error("user left")), 5);
        return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
      };
      const err = await failure(start(agentWith(handler, { tools: { lookup: lookup() } }), "go", { signal: ac.signal }));
      expect([err?.name, err?.message]).toEqual(["AbortError", "user left"]);
      expect([err.partial.turns, err.partial.usage.totalTokens, err.partial.toolResults.length]).toEqual([2, 4, 1]);
    });
  });
}
