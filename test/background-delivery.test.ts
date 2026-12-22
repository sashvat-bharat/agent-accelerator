import { describe, it, expect, afterEach, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { Agent, type AgentConfig, BackgroundTaskStore, loadSessionDir, sessionDirFor } from "../src/index.ts";

// A sub-agent's finished answer must reach the conversation and stay there: through a failed run, a full steer inbox, a
// run that ends before it can take it, and a crash between "delivered" and "saved".

const RESULT = "THE-FINDING";
const dirs: string[] = [];
const agents: Agent[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
const reply = (stream: boolean, content: string | null, spawns = 0): Response => {
  const args = '{"command":"spawn","name":"scout","instructions":"Scout.","task":"look"}';
  const calls = Array.from({ length: spawns }, (_, index) => ({ index, id: `call_${index}`, type: "function", function: { name: "subagents", arguments: args } }));
  const message = { role: "assistant", content, ...(spawns ? { tool_calls: calls } : {}) };
  const finish = spawns ? "tool_calls" : "stop";
  if (stream)
    return new Response(`data: ${JSON.stringify({ id: "r", choices: [{ delta: message, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  return new Response(JSON.stringify({ id: "r", choices: [{ message, finish_reason: finish }], usage }), { status: 200, headers: { "content-type": "application/json" } });
};
const gate = () => {
  let open!: () => void;
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { open, passed };
};

/** The saved session as a restart would load it (the sub-agent's trace holds its text too, so only these two parts count). */
const onDisk = (dir: string, agent: Agent) => loadSessionDir(sessionDirFor(dir, agent.sessionId))!.session;
const savedMessages = (dir: string, agent: Agent) => onDisk(dir, agent).messages.filter((m) => String(m.content).includes(RESULT)).length;
const inHistory = (agent: Agent): number => agent.context.messages.filter((m) => String(m.content).includes(RESULT)).length;

/**
 * An agent that spawns a sub-agent in its first run and is then held busy in a second one. `finish()` lets the sub-agent
 * answer while that run waits for the model; `answer` says how the model calls after the held one go.
 */
async function busyAgent(config: Partial<AgentConfig> = {}, afterwards: () => Response | undefined = () => undefined, spawns = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-delivery-"));
  dirs.push(dir);
  const worker = gate();
  const held = gate();
  const entered = gate();
  const wakes: unknown[] = [];
  let holding = false;
  const agent = new Agent({
    model: "compat/main-m",
    apiKey: "k",
    baseUrl: "https://example.test/v1",
    persist: { dir },
    runRetries: 0,
    retry: { maxRetries: 0 },
    dynamicSubagents: { model: "compat/worker-m" },
    onWake: (_stream, info) => wakes.push(info),
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const stream = body.stream === true;
      if (body.model === "worker-m") {
        await worker.passed;
        return reply(stream, RESULT);
      }
      const last = body.messages.at(-1);
      if (last.role === "user" && last.content === "spawn one") return reply(stream, null, spawns);
      if (last.role === "user" && last.content === "stay busy") {
        holding = true;
        entered.open();
        await held.passed;
        return reply(stream, "waiting");
      }
      return (holding ? afterwards() : undefined) ?? reply(stream, "noted");
    }) as unknown as typeof fetch,
    ...config,
  });
  agents.push(agent);
  await agent.run("spawn one");
  const run = agent.run("stay busy").then(
    () => "finished",
    () => "failed"
  );
  await entered.passed;
  const finish = async () => {
    worker.open();
    await agent.workers.waitAll();
  };
  const record = () => BackgroundTaskStore.forSession(dir, agent.sessionId).list()[0]!;
  return { agent, dir, run, finish, release: held.open, wakes, record };
}

describe("a sub-agent's answer that arrives while the agent is busy", () => {
  for (const onFailure of ["auto", "rollback"] as const)
    it(`stays in the history when that run then fails ("${onFailure}")`, async () => {
      const t = await busyAgent({ onFailure }, () => new Response('{"error":{"message":"bad"}}', { status: 400 }));
      await t.finish();
      t.release();
      expect(await t.run).toBe("failed");
      await t.agent.waitForIdle();
      expect(inHistory(t.agent)).toBe(1);
      expect(t.record().status).toBe("delivered");
    });

  it("joins that run however many there are, without using up the room for your own steers", async () => {
    const t = await busyAgent({ midSession: { maxSteers: 1 } }, undefined, 3);
    await t.finish();
    await Bun.sleep(5); // three answers now wait, more than the steer limit
    expect(t.agent.steerPendingCount).toBe(0); // they are not your steers
    const steered = t.agent.steer("and be brief");
    t.release();
    await t.run;
    await steered;
    await t.agent.waitForIdle();
    expect(t.wakes).toHaveLength(0); // none had to wait for a turn of its own
    expect(inHistory(t.agent)).toBe(3);
    expect(BackgroundTaskStore.forSession(t.dir, t.agent.sessionId).list().map((r) => r.status)).toEqual(["delivered", "delivered", "delivered"]);
  });

  it("gets a wake turn when the run ends before it could take it", async () => {
    const t = await busyAgent({ maxTurns: 1 });
    await t.finish();
    t.release();
    await t.run;
    await t.agent.waitForIdle();
    expect(t.wakes).toHaveLength(1);
    expect(inHistory(t.agent)).toBe(1);
    expect(t.record().status).toBe("delivered");
  });

  it("is not saved as a waiting prompt, and is not marked delivered while it only waits", async () => {
    const t = await busyAgent();
    await t.finish();
    await Bun.sleep(5);
    expect(JSON.stringify(onDisk(t.dir, t.agent).pending ?? {})).not.toContain(RESULT); // its task record holds it for now
    expect(t.record().status).toBe("completed");
    t.release();
    await t.run;
    await t.agent.waitForIdle();
    expect(t.record().status).toBe("delivered");
  });
});

describe("marking an answer delivered", () => {
  for (const busy of [true, false])
    it(`comes after the conversation that holds it is saved (${busy ? "busy run" : "wake turn"})`, async () => {
      const t = await busyAgent();
      const held: number[] = [];
      const mark = BackgroundTaskStore.prototype.markDelivered;
      const spy = spyOn(BackgroundTaskStore.prototype, "markDelivered").mockImplementation(function (this: BackgroundTaskStore, ...args) {
        held.push(savedMessages(t.dir, t.agent));
        return mark.apply(this, args);
      });
      try {
        if (!busy) {
          t.release();
          await t.run;
        }
        await t.finish();
        t.release();
        await t.run;
        await t.agent.waitForIdle();
        expect(held).toEqual([1]);
      } finally {
        spy.mockRestore();
      }
    });
});
