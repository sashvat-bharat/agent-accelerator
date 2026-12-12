import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { Agent, tool } from "../src/index.ts";
import { loadSessionDir, sessionDirFor } from "../src/session/store.ts";

// importSession moves an agent to the imported session: what that session still had to do comes with it (finished tool
// results, waiting prompts), its own workers load, and the old session's workers are left behind.
const roots: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "accel-import-"));
  roots.push(d);
  return d;
};
afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop() as string, { recursive: true, force: true });
});
const settle = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise<never>(() => {});
const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const textReply = (text: string) => json({ id: "r", choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], usage });
const callsReply = (names: string[]) =>
  json({
    id: "r",
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: names.map((n) => ({ id: `call_${n}`, type: "function", function: { name: n, arguments: "{}" } })),
        },
      },
    ],
    usage,
  });
const lastUser = (body: any): string => [...body.messages].reverse().find((m: any) => m.role === "user")?.content;
const mk = (root: string, handler: (body: any) => Promise<Response> | Response, extra: Record<string, unknown> = {}) =>
  new Agent({
    model: "groq/test-model",
    apiKey: "k",
    baseUrl: "https://example.test/v1",
    persist: { dir: root },
    resume: "explicit",
    fetch: (async (_url: string, init: RequestInit) => handler(JSON.parse(String(init.body)))) as unknown as typeof fetch,
    ...extra,
  });

describe("importSession", () => {
  it("brings a cut-off session's finished tool results and waiting prompts, so resume() repeats nothing", async () => {
    const root = tmp();
    const runs = { a: 0, b: 0 };
    let hangB = true;
    const tools = {
      tool_a: tool({ description: "a", input: z.object({}), execute: async () => `A:${++runs.a}` }),
      tool_b: tool({ description: "b", input: z.object({}), execute: async () => (runs.b++, hangB ? never() : "B") }),
    };
    const first = mk(root, async () => callsReply(["tool_a", "tool_b"]), { tools, sessionId: "s1" });
    first.run("do both"); // tool_b hangs: the process 'dies' here
    await settle(40);
    void first.queue("then this");
    await settle();
    hangB = false;

    const seen: any[] = [];
    const agent = mk(root, async (body) => (seen.push(body), textReply(`re: ${lastUser(body)}`)), { tools }); // the recipe: a new agent, then importSession
    agent.importSession(loadSessionDir(sessionDirFor(root, "s1"))!.session);
    expect(agent.toolRecords.map((t) => [t.name, t.result])).toEqual([["tool_a", "A:1"]]);
    expect(agent.interrupted().map((r) => [r.prompt, r.waiting ?? false])).toEqual([["do both", false], ["then this", true]]);
    await agent.resume();
    await settle();
    const results = seen[0].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
    expect(results[0]).toBe("A:1"); // its saved result, not "interrupted"
    expect(results[1]).toMatch(/tool_b.*interrupted/);
    expect(runs).toEqual({ a: 1, b: 1 }); // nothing ran twice
    expect(seen.map(lastUser)).toEqual(["do both", "then this"]); // the waiting prompt ran after it
  });

  it("drops the old session's workers and loads the new session's", async () => {
    const root = tmp();
    const echo = async (body: any) => textReply(`echo:${lastUser(body)}`);
    const withWorkers = (sessionId: string) =>
      mk(root, echo, { sessionId, dynamicSubagents: { model: "groq/w", maxSpawn: 4 } });
    const spec = (name: string) => ({ name, role: "r", instructions: "i", task: "t" });
    const one = withWorkers("p1");
    await one.workers.spawn(spec("one"));
    await one.workers.waitAll();
    const two = withWorkers("p2");
    await two.workers.spawn(spec("two"));
    await two.workers.waitAll();
    expect(one.workers.list().map((w) => w.name)).toEqual(["one"]);
    one.importSession({ sessionId: "p2", messages: [] } as never);
    expect(one.workers.list().map((w) => w.name)).toEqual(["two"]);
  });

  it("takes the system prompt from the agent's instructions, as every run does", () => {
    const agent = mk(tmp(), async () => textReply("x"), { instructions: "NEW RULES" });
    agent.importSession({ sessionId: "s2", messages: [], systemPrompt: "OLD RULES" } as never);
    expect(agent.context.systemPrompt).toContain("NEW RULES");
    expect(agent.context.systemPrompt).not.toContain("OLD RULES");
  });
});
