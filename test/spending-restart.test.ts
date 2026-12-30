import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { Agent, type AgentConfig, sessionDirFor } from "../src/index.ts";

// Spending across a restart: the chat cap still counts everything spent before it, also for the first helper started
// afterwards, and no fixed helper's spending is added twice.

const dirs: string[] = [];
const agents: Agent[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise<never>(() => {});
const tmp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-spend-"));
  dirs.push(dir);
  return dir;
};
const reply = (stream: boolean, content: string | null, call?: { name: string; args: unknown }): Response => {
  const calls = call ? [{ index: 0, id: "call_0", type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] : undefined;
  const message = { role: "assistant", content, ...(calls ? { tool_calls: calls } : {}) };
  const finish = call ? "tool_calls" : "stop";
  const usage = { prompt_tokens: 999, completion_tokens: 1, total_tokens: 1000 };
  if (stream)
    return new Response(`data: ${JSON.stringify({ id: "r", choices: [{ delta: message, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  return new Response(JSON.stringify({ id: "r", choices: [{ message, finish_reason: finish }], usage }), { status: 200, headers: { "content-type": "application/json" } });
};

/** A model: the lead calls its "helper" tool when asked to "delegate"; the helper ("compat/f") answers, or looks twice first when `steps`. */
function model(options: { requests?: string[]; hangOn?: (body: any) => boolean; steps?: boolean } = {}) {
  return (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    options.requests?.push(body.model);
    if (options.hangOn?.(body)) await never();
    const stream = body.stream === true;
    const hasTool = body.messages.some((m: any) => m.role === "tool");
    if (body.model === "f" && options.steps && !hasTool) return reply(stream, null, { name: "look", args: {} });
    if (body.model !== "f" && body.messages.at(-1).content === "delegate") return reply(stream, null, { name: "helper", args: { task: "work" } });
    return reply(stream, "ok");
  }) as unknown as typeof fetch;
}

const wire = { apiKey: "k", baseUrl: "https://example.test/v1" };
const lead = (dir: string, fetchImpl: typeof fetch, config: Partial<AgentConfig> = {}, keep = true): Agent => {
  const agent = new Agent({ ...wire, model: "compat/p", sessionId: "chat", persist: { dir }, fetch: fetchImpl, runRetries: 0, ...config });
  if (keep) agents.push(agent); // an agent that stands for a dead process is never closed: it writes nothing more
  return agent;
};
const helper = (fetchImpl: typeof fetch): Agent =>
  new Agent({ ...wire, name: "helper", model: "compat/f", fetch: fetchImpl, tools: { look: { description: "l", input: { type: "object" }, execute: async () => "seen" } as never } });
const dynamic = { dynamicSubagents: { model: "compat/w" } };

describe("the chat cap after a restart", () => {
  it("counts what was spent before, for a sub-agent started before any run", async () => {
    const dir = tmp();
    const first = lead(dir, model(), dynamic);
    await first.run("hello");
    await first.run("again");
    await first.close();
    const requests: string[] = [];
    const after = lead(dir, model({ requests }), { ...dynamic, sessionBudget: { maxTotalTokens: 2000 } });
    await expect(after.workers.spawn({ name: "r", instructions: "Work.", task: "t" })).rejects.toThrow(/Session budget reached/);
    expect(requests).toEqual([]);
  });

  it("stops a recovered sub-agent when nothing else was cut off", async () => {
    const dir = tmp();
    const before = lead(dir, model({ hangOn: (body) => body.model === "f" }), { subagents: [helper(model({ hangOn: () => true }))] }, false);
    await before.run("delegate"); // two turns of the lead are spent; the helper never answers: the process 'dies'
    await sleep(20);
    const requests: string[] = [];
    const after = lead(dir, model({ requests }), { subagents: [helper(model({ requests }))], sessionBudget: { maxTotalTokens: 2000 } });
    await after.waitForIdle();
    expect(requests).toEqual([]);
  });

  it("counts the turns of a fixed sub-agent that was still running", async () => {
    const dir = tmp();
    const dies = model({ steps: true, hangOn: (body) => body.model === "f" && body.messages.some((m: any) => m.role === "tool") });
    const before = lead(dir, model(), { subagents: [helper(dies)] }, false);
    await before.run("delegate"); // the lead spends 2000, the helper 1000 on its first turn and then hangs
    await sleep(30);
    const after = lead(dir, model(), { ...dynamic, sessionBudget: { maxTotalTokens: 2500 }, resume: "explicit" });
    await expect(after.workers.spawn({ name: "r", instructions: "Work.", task: "t" })).rejects.toThrow(/3000 of 2500 tokens/);
  });
});

describe("a fixed sub-agent's spending after a crash between saving it and ending its task", () => {
  it("is not added a second time", async () => {
    const dir = tmp();
    const make = () => lead(dir, model(), { subagents: [helper(model())] });
    const before = make();
    await before.run("delegate");
    await before.waitForIdle();
    const spent = before.usageReport().total.tokens.total;
    await before.close();
    // What a kill just before the task was marked completed leaves: the spending saved, the task and worker still open.
    const session = sessionDirFor(dir, "chat");
    for (const name of fs.readdirSync(path.join(session, "background")).filter((n) => n.endsWith(".json"))) {
      const file = path.join(session, "background", name);
      const { finishedAt: _at, result: _result, deliveredAt: _delivered, ...record } = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify({ ...record, status: "running" }));
    }
    for (const name of fs.readdirSync(path.join(session, "workers"))) {
      const file = path.join(session, "workers", name, "worker.json");
      const { closedAt: _closed, ...meta } = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify({ ...meta, status: "open" }));
    }
    const after = make();
    await after.waitForIdle();
    const helperLine = after.usageReport().workers.find((w) => w.name === "helper")!;
    expect(helperLine.turns).toBe(1);
    expect(after.usageReport().total.tokens.total).toBe(spent + 1000); // only the wake turn that reads the answer again
  });
});
