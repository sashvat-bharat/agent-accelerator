import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { z } from "zod";
import { Agent, BackgroundTaskStore, fauxProvider, tool, type AgentConfig, type Message } from "../src/index.ts";

// A background tool call is saved with the session, so a restart neither loses nor silently repeats it.

const dirs: string[] = [];
const agents: Agent[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-bgtool-"));
  dirs.push(dir);
  return dir;
};
const said = (messages: Message[]): string => JSON.stringify(messages);
const never = new Promise<string>(() => {});

const model = () =>
  fauxProvider(
    [
      (r) => {
        const last = r.body.messages.at(-1) as Message;
        if (last.role === "user" && r.lastUserText === "start")
          return { toolCalls: [{ name: "slow", arguments: { job: "alpha" }, id: "c1" }] };
        return "ok";
      },
    ],
    { repeatLast: true }
  );
const slow = (execute: (job: string) => Promise<string>, extra: { replay?: "safe" } = {}) =>
  tool({ name: "slow", description: "Takes long.", background: true, input: z.object({ job: z.string() }), ...extra, execute: ({ job }) => execute(job) });

// An Agent of session "lead" saving under `dir`.
const make = (dir: string, config: Partial<AgentConfig> & { tools: NonNullable<AgentConfig["tools"]> }) => {
  const faux = model();
  const agent = new Agent({ ...faux.config, sessionId: "lead", persist: { dir }, ...config });
  return { agent, faux };
};
const records = (dir: string) => BackgroundTaskStore.forSession(dir, "lead").list();

describe("a background tool call across a restart", () => {
  it("is saved while it runs, and delivered once it has finished", async () => {
    const dir = tempDir();
    const { agent } = make(dir, { tools: { slow: slow(async (job) => `RESULT-OF-${job}`) } });
    agents.push(agent);
    await agent.run("start");
    await agent.waitForIdle();
    expect(records(dir).map((t) => [t.kind, t.workerName, t.task, t.status, t.result?.text])).toEqual([
      ["tool", "slow", '{"job":"alpha"}', "delivered", "RESULT-OF-alpha"],
    ]);
  });

  it("runs again after a crash when that is safe", async () => {
    const dir = tempDir();
    // Never closed, as in the other crash tests: a dead process writes nothing more.
    const dead = make(dir, { tools: { slow: slow(() => never, { replay: "safe" }) } });
    await dead.agent.run("start");
    const jobs: string[] = [];
    const after = make(dir, {
      tools: { slow: slow(async (job) => (jobs.push(job), "SECOND-TRY"), { replay: "safe" }) },
    });
    agents.push(after.agent);
    await after.agent.waitForIdle();
    expect(jobs).toEqual(["alpha"]);
    expect(said(after.agent.context.messages)).toContain("SECOND-TRY");
    expect(records(dir).map((t) => t.status)).toEqual(["delivered"]);
  });

  it("is not run again when that is not safe: the model is told it was interrupted", async () => {
    const dir = tempDir();
    const dead = make(dir, { tools: { slow: slow(() => never) } });
    await dead.agent.run("start");
    let runs = 0;
    const after = make(dir, { tools: { slow: slow(async () => `${++runs}`) } });
    agents.push(after.agent);
    await after.agent.waitForIdle();
    expect(runs).toBe(0);
    expect(said(after.agent.context.messages)).toContain("may have partly run");
    expect(records(dir).map((t) => t.status)).toEqual(["delivered"]);
  });

  it("delivers a result that was saved but never read", async () => {
    const dir = tempDir();
    const earlier = make(dir, { tools: { slow: slow(() => never) } });
    await earlier.agent.run("hello");
    await earlier.agent.close();
    const store = BackgroundTaskStore.forSession(dir, "lead");
    store.create({ id: "slow-abc", kind: "tool", workerId: "c1", workerName: "slow", workerSessionId: "lead", task: "{}", wake: true });
    store.markCompleted("slow-abc", { text: "SAVED-RESULT" });
    const { agent } = make(dir, { tools: { slow: slow(() => never) } });
    agents.push(agent);
    await agent.waitForIdle();
    expect(said(agent.context.messages)).toContain("[background slow slow-abc] finished:\\nSAVED-RESULT");
  });

  it("stays cancelled after close(), and a named session's call is not saved", async () => {
    const dir = tempDir();
    const first = make(dir, { tools: { slow: slow(() => never, { replay: "safe" }) } });
    await first.agent.run("start", { sessionId: "bob" });
    expect(records(dir)).toEqual([]);
    await first.agent.run("start");
    await first.agent.close();
    expect(records(dir).map((t) => t.status)).toEqual(["cancelled"]);
  });
});
