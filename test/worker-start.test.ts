import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { Agent, ValidationError, fauxProvider } from "../src/index.ts";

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
