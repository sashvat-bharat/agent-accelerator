import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { Agent, type AgentConfig, agentToTool, BackgroundTaskStore, fauxProvider } from "../src/index.ts";

// A sub-agent that starts its own sub-agents must read their answers before its task counts as finished.

const agents: Agent[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); // after the agents: closing still writes
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const gate = () => {
  let open!: () => void;
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { open, passed };
};
const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
const reply = (stream: boolean, content: string | null, call?: { name: string; args: unknown }): Response => {
  const calls = call ? [{ index: 0, id: `call_${call.name}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] : undefined;
  const message = { role: "assistant", content, ...(calls ? { tool_calls: calls } : {}) };
  const finish = call ? "tool_calls" : "stop";
  if (stream)
    return new Response(`data: ${JSON.stringify({ id: "r", choices: [{ delta: message, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  return new Response(JSON.stringify({ id: "r", choices: [{ message, finish_reason: finish }], usage }), { status: 200, headers: { "content-type": "application/json" } });
};
const spawn = (name: string, task: string) => ({ name: "subagents", args: { command: "spawn", name, instructions: "Work.", task } });

interface Script {
  /** Holds the intern's answer until opened. */
  intern: Promise<void>;
  /** Every request the manager made, as the text of its conversation. */
  manager: string[];
  /** Set when the intern's request was aborted. */
  internStopped?: boolean;
}

// The model behind all three levels, told apart by the first message of the conversation.
function model(script: Script) {
  return (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const stream = body.stream === true;
    const users = body.messages.filter((m: any) => m.role === "user").map((m: any) => String(m.content));
    const all = JSON.stringify(body.messages);
    const hasTool = body.messages.some((m: any) => m.role === "tool");
    if (users[0] === "INTERN") {
      init.signal?.addEventListener("abort", () => (script.internStopped = true));
      await script.intern;
      return reply(stream, "NESTED-ANSWER");
    }
    if (users[0] === "MANAGE") {
      script.manager.push(all);
      if (!hasTool) return reply(stream, null, spawn("intern", "INTERN"));
      if (all.includes("NESTED-ANSWER")) return reply(stream, "final report: NESTED-ANSWER");
      return reply(stream, all.includes("NEW-ORDER") ? "order taken" : "waiting for the intern");
    }
    // the top agent
    if (all.includes("final report:") || all.includes("waiting for the intern")) return reply(stream, "top done");
    if (users.at(-1) === "go" && !hasTool) return reply(stream, null, spawn("manager", "MANAGE"));
    return reply(stream, "started");
  }) as unknown as typeof fetch;
}

const make = (script: Script, config: Partial<AgentConfig> = {}) => {
  const agent = new Agent({ model: "compat/top-m", apiKey: "k", baseUrl: "https://example.test/v1", fetch: model(script), runRetries: 0, ...config });
  agents.push(agent);
  return agent;
};
const helpers = { dynamicSubagents: { model: "compat/worker-m", maxDepth: 2 } } satisfies Partial<AgentConfig>;
const said = (agent: Agent): string => JSON.stringify(agent.context.messages);
const open = (): Script => ({ intern: sleep(10) as Promise<void>, manager: [] });

describe("a worker that starts its own workers", () => {
  it("reads their answers before its own counts (a dynamic worker)", async () => {
    const script = open();
    const agent = make(script, helpers);
    await agent.run("go");
    await agent.waitForIdle();
    expect(script.manager.at(-1)).toContain("NESTED-ANSWER");
    expect(said(agent)).toContain("final report: NESTED-ANSWER");
    const manager = await agent.workers.wait(agent.workers.list()[0]!.id);
    expect(manager.text).toBe("final report: NESTED-ANSWER");
    expect(manager.metadata.usage.totalTokens).toBeGreaterThanOrEqual(12); // every turn of the task, not only the first
  });

  it("does the same as a fixed sub-agent, and as a tool made with agentToTool()", async () => {
    for (const how of ["subagents", "tool"] as const) {
      const script = open();
      const manager = new Agent({ name: "manager", model: "compat/worker-m", apiKey: "k", baseUrl: "https://example.test/v1", fetch: model(script), ...helpers });
      agents.push(manager);
      const lead = new Agent({
        model: "compat/top-m",
        apiKey: "k",
        baseUrl: "https://example.test/v1",
        runRetries: 0,
        ...(how === "subagents" ? { subagents: [manager] } : { tools: { manager: agentToTool(manager) } }),
        fetch: (async (_url: string, init: RequestInit) => {
          const body = JSON.parse(String(init.body));
          const hasTool = body.messages.some((m: any) => m.role === "tool");
          return reply(body.stream === true, hasTool ? "done" : null, hasTool ? undefined : { name: "manager", args: { task: "MANAGE" } });
        }) as unknown as typeof fetch,
      });
      agents.push(lead);
      await lead.run("go");
      await lead.waitForIdle();
      expect(said(lead)).toContain("final report: NESTED-ANSWER");
      expect(script.manager.at(-1)).toContain("MANAGE"); // it still knew its task when the answer came
    }
  });

  it("takes a new instruction while it only waits for them", async () => {
    const intern = gate();
    const script: Script = { intern: intern.passed, manager: [] };
    const agent = make(script, helpers);
    await agent.run("go");
    await sleep(30); // the manager's own turn is over; the intern is still out
    const id = agent.workers.list()[0]!.id;
    expect(agent.workers.steer(id, "NEW-ORDER").status).toBe("steered");
    await sleep(30);
    expect(script.manager.some((request) => request.includes("NEW-ORDER"))).toBe(true);
    intern.open();
    await agent.waitForIdle();
    expect((await agent.workers.wait(id)).text).toBe("final report: NESTED-ANSWER");
  });

  it("keeps what it was asked when a fixed sub-agent, which saves no history, is redirected while waiting", async () => {
    const intern = gate();
    const script: Script = { intern: intern.passed, manager: [] };
    const manager = new Agent({ name: "manager", model: "compat/worker-m", apiKey: "k", baseUrl: "https://example.test/v1", fetch: model(script), ...helpers });
    agents.push(manager);
    const lead = new Agent({
      model: "compat/top-m",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      runRetries: 0,
      subagents: [manager],
      fetch: (async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        const hasTool = body.messages.some((m: any) => m.role === "tool");
        return reply(body.stream === true, hasTool ? "done" : null, hasTool ? undefined : { name: "manager", args: { task: "MANAGE" } });
      }) as unknown as typeof fetch,
    });
    agents.push(lead);
    await lead.run("go");
    await sleep(30);
    const id = lead.workers.list()[0]!.id;
    lead.workers.steer(id, "NEW-ORDER");
    await sleep(30);
    intern.open();
    await lead.waitForIdle();
    expect(script.manager.at(-1)).toContain("MANAGE");
    expect(script.manager.at(-1)).toContain("NEW-ORDER");
    expect(said(lead)).toContain("final report: NESTED-ANSWER");
  });

  it("finishes the task after a restart, with the answer of a worker that was still out", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-nested-"));
    dirs.push(dir);
    const saved = { ...helpers, persist: { dir }, sessionId: "lead" };
    // Not closed at the end, as in the other crash tests: a dead process writes nothing more.
    const before = make({ intern: new Promise<void>(() => {}), manager: [] }, saved);
    agents.splice(agents.indexOf(before), 1);
    await before.run("go");
    await sleep(40); // the manager's turn is saved, its intern never answers: the process 'dies' here
    const script = open();
    const after = make(script, saved);
    await after.waitForIdle();
    expect(said(after)).toContain("final report: NESTED-ANSWER");
  });

  it("cancels them when it is cancelled, so nothing runs that nobody reads", async () => {
    const intern = gate();
    const script: Script = { intern: intern.passed, manager: [] };
    const agent = make(script, helpers);
    await agent.run("go");
    await sleep(30);
    await agent.workers.cancel(agent.workers.list()[0]!.id);
    await sleep(10);
    expect(script.internStopped).toBe(true);
    const asked = script.manager.length;
    intern.open();
    await agent.waitForIdle();
    await sleep(20);
    expect(script.manager.length).toBe(asked);
  });
});

describe("cancelling a worker whose own run has already ended", () => {
  it("still cancels it: nothing is delivered and the task is saved as cancelled", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-nested-"));
    dirs.push(dir);
    const faux = fauxProvider(
      [
        (r) => {
          if (r.lastUserText === "MANAGE") return "MANAGER-ANSWER";
          return r.body.messages.some((m: { role: string }) => m.role === "tool")
            ? "started"
            : { toolCalls: [{ name: "manager", arguments: { task: "MANAGE" } }] };
        },
      ],
      { repeatLast: true }
    );
    // Holds the worker's teardown open: its run has ended, its result is not recorded yet.
    const teardown = gate();
    const reached = gate();
    const original = Agent.prototype.waitForSubagents;
    Agent.prototype.waitForSubagents = async function (this: Agent) {
      if (this.name === "manager") {
        reached.open();
        await teardown.passed;
      }
      return original.call(this);
    };
    try {
      const manager = new Agent({ ...faux.config, name: "manager" });
      const lead = new Agent({ ...faux.config, subagents: [manager], persist: { dir }, sessionId: "lead" });
      agents.push(manager, lead);
      let woken = 0;
      lead.onWake(() => void woken++);
      await lead.run("go");
      await reached.passed;
      const id = lead.workers.list()[0]!.id;
      const cancelled = lead.workers.cancel(id);
      teardown.open();
      const answer = await cancelled;
      await lead.waitForIdle();
      expect(answer?.error).toBeDefined();
      expect(answer?.metadata.usage.totalTokens).toBeGreaterThan(0); // what it spent is still reported
      expect(woken).toBe(0);
      expect(said(lead)).not.toContain("MANAGER-ANSWER");
      expect(BackgroundTaskStore.forSession(dir, "lead").list().map((t) => t.status)).toEqual(["cancelled"]);
    } finally {
      Agent.prototype.waitForSubagents = original;
    }
  });
});
