import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { Agent, BackgroundTaskStore, fauxProvider, loadSessionDir, telemetryBus } from "../src/index.ts";

// A background task whose record cannot be written still gives its answer: only the record is lost.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const gate = () => {
  let open!: () => void;
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { open, passed };
};

// Deletes every saved task record of session "lead", so the next write to one fails.
const loseRecords = (dir: string): void =>
  fs.rmSync(path.join(dir, "lead", "background"), { recursive: true, force: true });

describe("a task record that cannot be written", () => {
  for (const outcome of ["answers", "fails"] as const) {
    it(`a worker that ${outcome}: wait() resolves, the result is delivered and a warning says why`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-record-"));
      dirs.push(dir);
      const held = gate();
      const faux = fauxProvider(
        [
          async (r) => {
            if (r.lastUserText !== "go") return "noted";
            await held.passed;
            if (outcome === "fails") throw new Error("model is down");
            return "WORKER-ANSWER";
          },
        ],
        { repeatLast: true }
      );
      const lead = new Agent({
        ...faux.config,
        sessionId: "lead",
        persist: { dir },
        dynamicSubagents: { model: faux.config.model },
      });
      const warned: string[] = [];
      const off = telemetryBus.onEvent((e) => void warned.push(e.code));
      let woken = 0;
      lead.onWake(() => void woken++);
      try {
        const { id } = await lead.workers.spawn({ name: "w", task: "go" }, { wake: true });
        loseRecords(dir);
        held.open();
        const reply = await lead.workers.wait(id);
        await lead.waitForIdle();
        expect(reply.text).toContain(outcome === "answers" ? "WORKER-ANSWER" : "model is down");
        expect(woken).toBe(1);
        expect(warned).toContain("session.background_write_failed");
      } finally {
        off();
        await lead.close();
      }
    });
  }
});

describe("a task whose run was never saved (a crash right after it was recorded)", () => {
  it("starts afresh after the restart instead of answering with the earlier task's answer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-record-"));
    dirs.push(dir);
    const faux = fauxProvider([(r) => `re: ${r.lastUserText}`], { repeatLast: true });
    const make = () =>
      new Agent({ ...faux.config, sessionId: "lead", persist: { dir }, dynamicSubagents: { model: faux.config.model } });
    const first = make();
    const { id, sessionId } = await first.workers.spawn({ name: "w", task: "one" });
    await first.workers.wait(id);
    await first.workers.message(id, "two");
    await first.workers.wait(id);
    const store = BackgroundTaskStore.forSession(dir, "lead");
    const workerRuns = loadSessionDir(path.join(dir, "lead", "workers", sessionId))!.session.runs!;
    // Each task records the run the worker had finished before it.
    expect(store.list().sort((a, b) => a.startedAt - b.startedAt).map((t) => t.priorRunId)).toEqual(["", workerRuns[0]!.id]);
    await first.close();

    // What a process leaves when it dies between writing the record of a third task and saving its prompt.
    store.create({
      id: `${id}-third`,
      kind: "dynamic",
      workerId: id,
      workerName: "w",
      workerSessionId: sessionId,
      task: "three",
      priorRunId: workerRuns[1]!.id,
      wake: true,
    });
    const again = make();
    await again.waitForIdle();
    expect(store.get(`${id}-third`)?.result?.text).toBe("re: three");
    await again.close();
  });
});
