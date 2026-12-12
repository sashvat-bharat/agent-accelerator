import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BackgroundTaskStore, backgroundDirPath, parseBackgroundTask } from "../src/session/background.ts";
import { backgroundDirFor, sessionDirFor } from "../src/session/store.ts";
import { telemetryBus, type TelemetryEvent } from "../src/telemetry.ts";
import { SecurityPolicyError, ValidationError } from "../src/types/errors.ts";
import type { RunTimingTrace } from "../src/types/timing.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeTempDir(prefix = "aa-bg-store-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTiming(runId = "run-1"): RunTimingTrace {
  return {
    runId,
    sessionId: "worker-sess-1",
    startedAt: 1_000,
    endedAt: 1_250,
    durationMs: 250,
    setupMs: 10,
    totalLlmMs: 180,
    totalConcurrencyWaitMs: 5,
    totalFirstByteMs: 40,
    totalThinkingMs: 25,
    totalOutputMs: 90,
    totalToolsMs: 45,
    totalSubagentsMs: 0,
    totalHookMs: 8,
    totalPersistMs: 7,
    turns: [
      {
        turn: 1,
        startedAt: 1_010,
        endedAt: 1_240,
        durationMs: 230,
        beforeRequestHookMs: 4,
        concurrencyWaitMs: 5,
        providerRequestMs: 180,
        firstByteMs: 40,
        thinkingMs: 25,
        outputMs: 90,
        toolBatchMs: 45,
        onYieldHookMs: 4,
        persistMs: 7,
        tools: [],
        subagents: [],
      },
    ],
  };
}

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("BackgroundTaskStore", () => {
  it("persists create, steer, timing, completed, failed, cancelled and delivered transitions durably", () => {
    const root = makeTempDir();
    const sessionDir = sessionDirFor(root, "main-sess-1");
    const store = BackgroundTaskStore.forSession(root, "main-sess-1");
    expect(store.dir).toBe(backgroundDirFor(root, "main-sess-1"));
    expect(store.dir).toBe(backgroundDirPath(sessionDir));
    expect(store.list()).toEqual([]);

    const created = store.create({
      id: "task-alpha",
      kind: "dynamic",
      workerId: "researcher-1",
      workerName: "researcher",
      workerSessionId: "worker-sess-1",
      callId: "call-1",
      parentRunId: "run-parent-1",
      task: "Inspect auth flows",
      instructions: "Be thorough.",
      tools: ["read_file", "grep"],
      startedAt: 1_000,
    });
    expect(created.version).toBe(1);
    expect(created.status).toBe("running");
    expect(created.steers).toEqual([]);
    expect(fs.existsSync(path.join(store.dir, "task-alpha.json"))).toBe(true);

    const steered = store.appendSteer("task-alpha", "Also check session rotation", 1_050);
    expect(steered.steers).toEqual([{ text: "Also check session rotation", at: 1_050 }]);
    expect(steered.updatedAt).toBe(1_050);

    const timed = store.setTiming("task-alpha", makeTiming("run-worker-1"), 1_100);
    expect(timed.timing?.durationMs).toBe(250);
    expect(timed.timing?.turns).toHaveLength(1);

    const completed = store.markCompleted(
      "task-alpha",
      {
        text: "Findings ready",
        metadata: {
          name: "researcher",
          task: "Inspect auth flows",
          model: "openai/gpt-5-nano",
          provider: "openai",
          durationMs: 250,
          turns: 1,
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          text: "Findings ready",
          runId: "run-worker-1",
          rootRunId: "run-parent-1",
        },
      },
      { finishedAt: 1_250, timing: makeTiming("run-worker-1-final") }
    );
    expect(completed.status).toBe("completed");
    expect(completed.result?.text).toBe("Findings ready");
    expect(completed.result?.metadata?.name).toBe("researcher");
    expect(completed.finishedAt).toBe(1_250);
    expect(completed.timing?.runId).toBe("run-worker-1-final");

    expect(store.listActive()).toEqual([]);
    expect(store.listUndelivered().map((t) => t.id)).toEqual(["task-alpha"]);

    const delivered = store.markDelivered("task-alpha", 1_300);
    expect(delivered.status).toBe("delivered");
    expect(delivered.deliveredAt).toBe(1_300);
    expect(store.markDelivered("task-alpha", 1_400).deliveredAt).toBe(1_300);
    expect(store.listUndelivered()).toEqual([]);

    store.create({
      id: "task-beta",
      kind: "fixed",
      workerId: "reviewer-2",
      workerName: "reviewer",
      workerSessionId: "worker-sess-2",
      task: "Review diff",
      startedAt: 1_500,
    });
    store.create({
      id: "task-gamma",
      kind: "fixed",
      workerId: "reviewer-3",
      workerName: "reviewer",
      workerSessionId: "worker-sess-3",
      task: "Run audit",
      startedAt: 1_600,
    });

    const failed = store.markFailed("task-beta", "provider rate limited", { finishedAt: 1_550 });
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("provider rate limited");
    expect(store.listActive().map((t) => t.id)).toEqual(["task-gamma"]);
    expect(store.listUndelivered().map((t) => t.id)).toEqual(["task-beta"]);

    const cancelled = store.markCancelled("task-gamma", { finishedAt: 1_650, error: "agent closed" });
    expect(cancelled.status).toBe("cancelled");
    expect(store.markCancelled("task-gamma", { finishedAt: 1_700 }).finishedAt).toBe(1_650);
    expect(store.list().map((t) => t.id)).toEqual(["task-alpha", "task-beta", "task-gamma"]);

    // State transition guards
    expect(() => store.appendSteer("task-alpha", "too late")).toThrow(ValidationError);
    expect(() => store.markCompleted("task-beta", { text: "nope" })).toThrow(ValidationError);
    expect(() => store.markCancelled("task-alpha")).toThrow(ValidationError);

    expect(store.remove("task-gamma")).toBe(true);
    expect(store.get("task-gamma")).toBeNull();
    expect(store.remove("task-gamma")).toBe(false);
  });

  it("restores from .bak when primary JSON is corrupt, quarantines damaged files and rejects id mismatches", () => {
    const root = makeTempDir();
    const store = BackgroundTaskStore.forSession(root, "main-sess-2");
    const warnings: TelemetryEvent[] = [];
    cleanups.push(
      telemetryBus.onEvent((e) => {
        if (e.code === "session.background_corrupt") warnings.push(e);
      })
    );

    store.create({
      id: "task-1",
      kind: "dynamic",
      workerId: "w-1",
      workerName: "worker",
      workerSessionId: "ws-1",
      task: "First step",
      startedAt: 500,
    });
    // Second durable write links version 1 into `.bak`
    store.appendSteer("task-1", "Second step", 520);

    const file = path.join(store.dir, "task-1.json");
    const bak = `${file}.bak`;
    expect(fs.existsSync(bak)).toBe(true);

    // Corrupt primary JSON -> falls back to `.bak` (which has initial created record) and quarantines damaged file
    fs.writeFileSync(file, "{corrupt json!!!");
    const restored = store.get("task-1");
    expect(restored).not.toBeNull();
    expect(restored?.task).toBe("First step");
    expect(restored?.steers).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect((warnings[0]?.data as { restored: boolean }).restored).toBe(true);
    const corruptFiles1 = fs.readdirSync(store.dir).filter((n) => n.startsWith("task-1.json.corrupt-"));
    expect(corruptFiles1).toHaveLength(1);
    // Primary is healed on disk from `.bak`
    expect(parseBackgroundTask(fs.readFileSync(file, "utf8"))?.id).toBe("task-1");

    // Stray `.tmp-*` or invalid-id JSON files are ignored cleanly, and full primary+.bak corruption quarantines and returns null
    fs.writeFileSync(path.join(store.dir, "task-1.json.tmp-999-abc"), "{torn");
    fs.writeFileSync(file, JSON.stringify({ ...restored, id: "wrong-id" }));
    fs.writeFileSync(bak, "not-valid-either");
    expect(store.get("task-1")).toBeNull();
    expect(warnings).toHaveLength(2);
    expect((warnings[1]?.data as { restored: boolean }).restored).toBe(false);
    expect(store.list()).toEqual([]);
  });

  it("enforces strict taskId grammar, traversal protection and payload validation", () => {
    const root = makeTempDir();
    const store = BackgroundTaskStore.forSession(root, "main-sess-3");

    for (const badId of ["", ".", "..", "../escape", "dir/task", ".hidden", "a".repeat(65), "bad id"]) {
      expect(() =>
        store.create({
          id: badId,
          kind: "dynamic",
          workerId: "w",
          workerName: "w",
          workerSessionId: "ws",
          task: "x",
        })
      ).toThrow();
    }

    expect(() => backgroundDirFor(root, "../escape")).toThrow(ValidationError);
    expect(parseBackgroundTask(JSON.stringify({ version: 2, id: "x" }))).toBeNull();
    expect(parseBackgroundTask(JSON.stringify({ version: 1, id: "x", timing: { bad: true } }))).toBeNull();
    expect(SecurityPolicyError).toBeDefined();
  });
});
