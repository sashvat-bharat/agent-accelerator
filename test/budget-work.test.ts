import { describe, it, expect, afterEach } from "bun:test";
import { Agent, agentToTool, BudgetExceededError, type AgentConfig } from "../src/index.ts";

// `budget` covers one piece of work: the run, the sub-agents it starts (at any depth) and the turns that read their
// answers. It is not wiped while they are still out, and it does not outlast them.

const agents: Agent[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.close();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const never = new Promise<void>(() => {});
const reply = (stream: boolean, tokens: number, content: string | null, calls: Array<{ name: string; args: unknown }> = []): Response => {
  const toolCalls = calls.map((c, index) => ({ index, id: `call_${index}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }));
  const message = { role: "assistant", content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
  const finish = toolCalls.length ? "tool_calls" : "stop";
  const usage = { prompt_tokens: tokens - 1, completion_tokens: 1, total_tokens: tokens };
  if (stream)
    return new Response(`data: ${JSON.stringify({ id: "r", choices: [{ delta: message, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  return new Response(JSON.stringify({ id: "r", choices: [{ message, finish_reason: finish }], usage }), { status: 200, headers: { "content-type": "application/json" } });
};
const spawn = (name: string) => ({ name: "subagents", args: { command: "spawn", name, instructions: "Work.", task: name } });

/**
 * A model that answers every conversation by its first message: "go" and "more" spawn the workers named in `asks`,
 * a worker named "manager" spawns "intern", every worker costs `workerTokens` and waits for `hold`.
 */
function model(options: { workerTokens?: number; hold?: Promise<void>; asks?: Record<string, Array<{ name: string; args: unknown }>> }) {
  return (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const stream = body.stream === true;
    const users = body.messages.filter((m: any) => m.role === "user").map((m: any) => String(m.content));
    const last = body.messages.at(-1);
    if (body.model === "worker-m") {
      if (users[0] === "manager") return body.messages.some((m: any) => m.role === "tool") ? reply(stream, 4, "waiting") : reply(stream, 4, null, [spawn("intern")]);
      await options.hold;
      return reply(stream, options.workerTokens ?? 4, "worker done");
    }
    const asked = last.role === "user" ? options.asks?.[String(last.content)] : undefined;
    return asked ? reply(stream, 4, null, asked) : reply(stream, 4, "ok");
  }) as unknown as typeof fetch;
}

const make = (fetchImpl: typeof fetch, config: Partial<AgentConfig>) => {
  const agent = new Agent({ model: "compat/top-m", apiKey: "k", baseUrl: "https://example.test/v1", fetch: fetchImpl, runRetries: 0, dynamicSubagents: { model: "compat/worker-m" }, ...config });
  agents.push(agent);
  return agent;
};
const toolResults = (agent: Agent): string => JSON.stringify(agent.context.messages.filter((m) => m.role === "tool"));

describe("a run's budget and its background sub-agents", () => {
  it("stops a sub-agent whose turns go over it, at any depth", async () => {
    for (const [first, config] of [
      ["solo", {}],
      ["manager", { dynamicSubagents: { model: "compat/worker-m", maxDepth: 2 } }],
    ] as const) {
      const agent = make(model({ workerTokens: 5000, asks: { go: [spawn(first)] } }), { budget: { maxTotalTokens: 1000 }, ...config });
      await agent.run("go").catch(() => {}); // the run itself stops too once the budget is spent
      await agent.waitForIdle();
      const [worker] = await agent.workers.waitAll();
      if (first === "solo") expect(worker!.error).toContain("Token budget exceeded");
      else expect((await agent.workers.waitAll()).length).toBe(1);
      expect(agent.budgetState!.totalTokens).toBeGreaterThan(5000); // the deepest turn was charged here too
    }
  });

  it("stays counted for a prompt sent while the sub-agent is still out, and starts afresh once it is done", async () => {
    let open!: () => void;
    const hold = new Promise<void>((resolve) => (open = resolve));
    const agent = make(model({ hold, asks: { go: [spawn("a")], more: [spawn("b")], after: [spawn("c")] } }), { budget: { maxTotalSubagents: 1 } });
    await agent.run("go");
    await agent.run("more").catch(() => {});
    expect(toolResults(agent)).toContain("maxTotalSubagents 1");
    expect(agent.workers.list()).toHaveLength(1);
    open();
    await agent.waitForIdle();
    await agent.run("after");
    await agent.waitForIdle();
    expect(agent.workers.list()).toHaveLength(2);
  });

  it("adds up the run, the sub-agent and the turn that reads its answer, each once", async () => {
    let open!: () => void;
    const hold = new Promise<void>((resolve) => (open = resolve));
    const agent = make(model({ hold, asks: { go: [spawn("a")] } }), { budget: { maxTotalTokens: 1000 } });
    await agent.run("go");
    open();
    await agent.waitForIdle();
    expect(agent.budgetState!.totalTokens).toBe(16); // two turns of the run, one of the sub-agent, one wake turn
  });

  it("gives a new prompt its own time, even while an earlier sub-agent is still out", async () => {
    const agent = make(model({ hold: never, asks: { go: [spawn("a")] } }), { budget: { maxDurationMs: 40 } });
    await agent.run("go");
    await sleep(70);
    expect((await agent.run("hello")).text).toBe("ok");
    await agent.workers.cancel(agent.workers.list()[0]!.id);
  });

  it("counts fixed sub-agents toward maxTotalSubagents", async () => {
    const helper = new Agent({ name: "helper", model: "compat/worker-m", apiKey: "k", baseUrl: "https://example.test/v1", fetch: model({}) });
    agents.push(helper);
    const calls = [
      { name: "helper", args: { task: "one" } },
      { name: "helper", args: { task: "two" } },
    ];
    const agent = make(model({ asks: { go: calls } }), { subagents: [helper], dynamicSubagents: undefined, budget: { maxTotalSubagents: 1 } });
    await agent.run("go").catch(() => {});
    await agent.waitForIdle();
    expect(toolResults(agent)).toContain("maxTotalSubagents 1");
    expect(agent.workers.list().length + (await agent.workers.waitAll()).length).toBeLessThanOrEqual(1);
  });

  it("does not apply the time limit of a finished run to a sub-agent started from code later", async () => {
    const agent = make(model({ hold: never }), { budget: { maxDurationMs: 30 } });
    await agent.run("hello");
    await sleep(60);
    const launch = await agent.workers.spawn({ name: "later", instructions: "Work.", task: "later" });
    expect(launch.status).toBe("running");
    await agent.workers.cancel(launch.id);
  });

  it("records tool results in context and partial before throwing when a worker exceeds budget", async () => {
    const worker = new Agent({ name: "helper", model: "compat/worker-m", apiKey: "k", baseUrl: "https://example.test/v1", fetch: model({ workerTokens: 200 }), stateless: true, runRetries: 0 });
    agents.push(worker);
    const agent = make(model({ asks: { go: [{ name: "helper", args: { task: "work" } }] } }), {
      dynamicSubagents: undefined,
      stateless: true,
      budget: { maxTotalTokens: 50 },
      tools: { helper: agentToTool(worker) },
    });
    const err = (await agent.run("go").catch((e) => e)) as BudgetExceededError & { partial?: { toolResults?: unknown[] } };
    expect(err).toBeInstanceOf(BudgetExceededError);
    expect(err.partial?.toolResults).toHaveLength(1);
    expect(agent.context.messages.some((m) => m.role === "tool")).toBe(true);
  });
});
