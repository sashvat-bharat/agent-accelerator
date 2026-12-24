import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { z } from "zod";
import { Agent, BackgroundTaskStore, ValidationError, fauxProvider, tool } from "../src/index.ts";

// Starting a worker's task: one task at a time however the calls arrive, and none after the parent is closed.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-start-"));
  dirs.push(dir);
  const faux = fauxProvider([(r) => `re: ${r.lastUserText}`], { repeatLast: true });
  const make = () =>
    new Agent({ ...faux.config, sessionId: "lead", persist: { dir }, dynamicSubagents: { model: faux.config.model } });
  return { faux, make };
};

describe("starting a worker's task", () => {
  it("two messages at once to a saved worker: one runs, the other is refused", async () => {
    const { faux, make } = setup();
    const first = make();
    const { id } = await first.workers.spawn({ name: "w", task: "one" });
    await first.workers.wait(id);
    await first.close();

    const again = make(); // the worker has no live Agent yet
    const calls = faux.calls.length;
    const [a, b] = await Promise.allSettled([again.workers.message(id, "two"), again.workers.message(id, "three")]);
    expect([a.status, b.status]).toEqual(["fulfilled", "rejected"]);
    expect((b as PromiseRejectedResult).reason).toBeInstanceOf(ValidationError);
    expect((await again.workers.wait(id)).text).toBe("re: two");
    expect(faux.calls.length).toBe(calls + 1);
    // Free again afterwards.
    await again.workers.message(id, "four");
    expect((await again.workers.wait(id)).text).toBe("re: four");
    await again.close();
  });

  for (const how of ["spawn", "message"] as const) {
    it(`${how}() overtaken by close() starts nothing`, async () => {
      const { faux, make } = setup();
      const first = make();
      const { id } = await first.workers.spawn({ name: "w", task: "one" });
      await first.workers.wait(id);
      await first.close();

      const agent = make();
      const calls = faux.calls.length;
      const started = how === "spawn" ? agent.workers.spawn({ name: "w2", task: "two" }) : agent.workers.message(id, "two");
      const closed = agent.close();
      await expect(started).rejects.toBeInstanceOf(ValidationError);
      await closed;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(faux.calls.length).toBe(calls);
    });
  }
});

describe("closing while a fixed sub-agent is working", () => {
  it("saves what it spent and records its task as cancelled before close() returns", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-start-"));
    dirs.push(dir);
    let reached!: () => void;
    const working = new Promise<void>((resolve) => (reached = resolve));
    const hang = tool({
      name: "hang",
      description: "Never ends.",
      input: z.object({}),
      execute: () => {
        reached();
        return new Promise<string>(() => {});
      },
    });
    const usage = { inputTokens: 7_000, outputTokens: 3_000, totalTokens: 10_000 };
    const faux = fauxProvider([
      { toolCalls: [{ name: "helper", arguments: { task: "dig" }, id: "c1" }] },
      "started",
    ]);
    const work = fauxProvider([{ toolCalls: [{ name: "hang", arguments: {}, id: "h1" }], usage }]);
    const make = () =>
      new Agent({
        ...faux.config,
        sessionId: "lead",
        persist: { dir },
        subagents: [new Agent({ ...work.config, name: "helper", tools: { hang } })],
      });
    const tokens = (a: Agent) => a.usageReport().total.tokens.input + a.usageReport().total.tokens.output;
    const lead = make();
    await lead.run("go");
    await working;
    const own = tokens(lead); // the running helper is not in the report yet
    lead.close(); // not awaited: everything is on disk when it returns
    expect(BackgroundTaskStore.forSession(dir, "lead").list().map((t) => t.status)).toEqual(["cancelled"]);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const again = make();
    expect(tokens(again)).toBe(own + 10_000);
    await again.close();
  });
});

describe("reopening a session right after closing it", () => {
  it("does not resume the task close() cancelled, so waiting for sub-agents ends cleanly", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-start-"));
    dirs.push(dir);
    const faux = fauxProvider([() => new Promise<string>((resolve) => setTimeout(() => resolve("late"), 30))], {
      repeatLast: true,
    });
    const make = () =>
      new Agent({ ...faux.config, sessionId: "lead", persist: { dir }, dynamicSubagents: { model: faux.config.model } });
    const first = make();
    await first.workers.spawn({ name: "w", task: "go" }, { wake: true });
    await new Promise((resolve) => setTimeout(resolve, 5));
    first.close();
    const again = make(); // before the cancelled run has settled
    await again.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(faux.calls).toHaveLength(1);
    expect(BackgroundTaskStore.forSession(dir, "lead").list().map((t) => t.status)).toEqual(["cancelled"]);
    await again.close();
  });
});

describe("a worker whose run cannot even start", () => {
  it("fails that task and stays usable, instead of staying busy for ever", async () => {
    const { faux, make } = setup();
    const agent = make();
    const { id } = await agent.workers.spawn({ name: "w", task: "one" });
    await agent.workers.wait(id);
    // As when the model list changes under an already built worker: stream() throws at once.
    const original = Agent.prototype.stream;
    Agent.prototype.stream = function (this: Agent, ...args: Parameters<Agent["stream"]>) {
      if (this.name === "w") throw new ValidationError("that model is gone");
      return original.apply(this, args);
    };
    try {
      await agent.workers.message(id, "two");
      const replies = await agent.workers.waitAll();
      expect(replies.at(-1)?.error).toContain("that model is gone");
    } finally {
      Agent.prototype.stream = original;
    }
    await agent.workers.message(id, "three");
    expect((await agent.workers.wait(id)).text).toBe("re: three");
    expect(faux.calls).toHaveLength(2);
    await agent.close();
  });
});
