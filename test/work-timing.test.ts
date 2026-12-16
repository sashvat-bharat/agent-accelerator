import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "../src/agent/agent.ts";
import { loadSessionDir, sessionDirFor } from "../src/session/store.ts";
import {
  closeWorkTiming,
  createRunTiming,
  extendWorkTiming,
  finalizeRunTiming,
  readRunTiming,
  readWorkTiming,
  summarizeRunTiming,
} from "../src/session/timing.ts";
import type { WorkTimingTrace } from "../src/types/timing.ts";
import { setHome } from "../src/utils/home.ts";

const SECOND = 1_000;
const T0 = 1_800_000_000_000;

const tempDirs: string[] = [];
const originalHome = path.join(process.cwd(), ".agent-accel");

afterEach(() => {
  setHome(originalHome);
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("extendWorkTiming: one piece of work over several runs", () => {
  it("a run that starts and ends the work alone has no waiting", () => {
    const work = extendWorkTiming(undefined, { id: "run_a", startedAt: T0, endedAt: T0 + 30 * SECOND }, true);
    expect(work).toEqual({
      id: "run_a",
      startedAt: T0,
      endedAt: T0 + 30 * SECOND,
      durationMs: 30 * SECOND,
      activeMs: 30 * SECOND,
      waitingMs: 0,
      runs: 1,
    });
  });

  it("the deep-research case: 10 s to launch, 10 minutes waiting, 30 s to answer is 10 min 40 s of work", () => {
    const ack = extendWorkTiming(undefined, { id: "run_ack", startedAt: T0, endedAt: T0 + 10 * SECOND }, false);
    // Still going: no end, no duration, no waiting yet.
    expect(ack).toEqual({ id: "run_ack", startedAt: T0, activeMs: 10 * SECOND, runs: 1 });

    const wakeStart = T0 + 10 * SECOND + 600 * SECOND;
    const done = extendWorkTiming(ack, { id: "run_wake", startedAt: wakeStart, endedAt: wakeStart + 30 * SECOND }, true);
    expect(done.id).toBe("run_ack"); // the id of the FIRST run, shared by every run of the work
    expect(done.startedAt).toBe(T0);
    expect(done.endedAt).toBe(wakeStart + 30 * SECOND);
    expect(done.durationMs).toBe(640 * SECOND);
    expect(done.activeMs).toBe(40 * SECOND);
    expect(done.waitingMs).toBe(600 * SECOND);
    expect(done.runs).toBe(2);
  });

  it("never changes `prev`, so a retried run can be worked out again from the same state", () => {
    const prev: WorkTimingTrace = { id: "run_a", startedAt: T0, activeMs: 10 * SECOND, runs: 1 };
    const frozen = JSON.stringify(prev);
    const run = { id: "run_b", startedAt: T0 + 20 * SECOND, endedAt: T0 + 25 * SECOND };
    const first = extendWorkTiming(prev, run, true);
    const second = extendWorkTiming(prev, run, true);
    expect(second).toEqual(first);
    expect(JSON.stringify(prev)).toBe(frozen);
    expect(first.runs).toBe(2); // not 3: the first attempt was not added to prev
  });

  it("work that already ended is never extended: the next run starts new work", () => {
    const ended = extendWorkTiming(undefined, { id: "run_a", startedAt: T0, endedAt: T0 + SECOND }, true);
    const next = extendWorkTiming(ended, { id: "run_b", startedAt: T0 + 5 * SECOND, endedAt: T0 + 6 * SECOND }, false);
    expect(next.id).toBe("run_b");
    expect(next.startedAt).toBe(T0 + 5 * SECOND);
    expect(next.runs).toBe(1);
    expect(next.activeMs).toBe(SECOND);
  });

  it("a clock that jumps back counts as zero, never a negative time", () => {
    const work = extendWorkTiming(undefined, { id: "run_a", startedAt: T0, endedAt: T0 - 5 * SECOND }, true);
    expect(work.activeMs).toBe(0);
    expect(work.durationMs).toBe(0);
    expect(work.waitingMs).toBe(0);
    expect(work.endedAt).toBe(T0);
  });

  it("a run that seems to end before it began adds nothing to the time already counted", () => {
    const prev: WorkTimingTrace = { id: "run_a", startedAt: T0, activeMs: 10 * SECOND, runs: 1 };
    const work = extendWorkTiming(prev, { id: "run_b", startedAt: T0 + 50 * SECOND, endedAt: T0 + 40 * SECOND }, false);
    expect(work.activeMs).toBe(10 * SECOND);
    expect(work.runs).toBe(2);
  });
});

describe("closeWorkTiming", () => {
  const open: WorkTimingTrace = { id: "run_a", startedAt: T0, activeMs: 10 * SECOND, runs: 1 };

  it("ends open work at the given time and works out the waiting", () => {
    const closed = closeWorkTiming(open, T0 + 100 * SECOND);
    expect(closed).toEqual({ ...open, endedAt: T0 + 100 * SECOND, durationMs: 100 * SECOND, waitingMs: 90 * SECOND });
  });

  it("leaves work that already ended as it is", () => {
    const closed = closeWorkTiming(open, T0 + 100 * SECOND);
    expect(closeWorkTiming(closed, T0 + 999 * SECOND)).toBe(closed);
  });

  it("never ends before the work started, and waiting is never negative", () => {
    const early = closeWorkTiming({ ...open, activeMs: 50 * SECOND }, T0 - SECOND);
    expect(early.endedAt).toBe(T0);
    expect(early.durationMs).toBe(0);
    expect(early.waitingMs).toBe(0);
  });
});

describe("readWorkTiming and the run timing that carries it", () => {
  it("rejects what is not work", () => {
    expect(readWorkTiming(null)).toBeUndefined();
    expect(readWorkTiming("x")).toBeUndefined();
    expect(readWorkTiming({ startedAt: T0 })).toBeUndefined(); // no id
    expect(readWorkTiming({ id: "", startedAt: T0 })).toBeUndefined();
    expect(readWorkTiming({ id: "run_a" })).toBeUndefined(); // no start
    expect(readWorkTiming({ id: "run_a", startedAt: -1 })).toBeUndefined();
  });

  it("keeps open work open and defaults what is missing", () => {
    expect(readWorkTiming({ id: "run_a", startedAt: T0 })).toEqual({ id: "run_a", startedAt: T0, activeMs: 0, runs: 1 });
    expect(readWorkTiming({ id: "run_a", startedAt: T0, activeMs: 5, runs: 3.9, durationMs: 7 })).toEqual({
      id: "run_a",
      startedAt: T0,
      activeMs: 5,
      runs: 3, // a whole number
    }); // an open piece of work has no duration, whatever the file says
  });

  it("works the duration of ended work out again, so an edited file cannot contradict itself", () => {
    const read = readWorkTiming({
      id: "run_a",
      startedAt: T0,
      endedAt: T0 + 100 * SECOND,
      durationMs: 1,
      waitingMs: 99_999,
      activeMs: 10 * SECOND,
      runs: 2,
    });
    expect(read).toEqual({
      id: "run_a",
      startedAt: T0,
      endedAt: T0 + 100 * SECOND,
      durationMs: 100 * SECOND,
      activeMs: 10 * SECOND,
      waitingMs: 90 * SECOND,
      runs: 2,
    });
  });

  it("a run timing keeps its work through summarize and a JSON round trip", () => {
    const work = extendWorkTiming(undefined, { id: "run_a", startedAt: T0, endedAt: T0 + 3 * SECOND }, true);
    const timing = summarizeRunTiming([], { runId: "run_a", startedAt: T0, endedAt: T0 + 3 * SECOND, durationMs: 3 * SECOND, work });
    expect(timing.work).toEqual(work);
    expect(readRunTiming(JSON.parse(JSON.stringify(timing)))?.work).toEqual(work);
  });

  it("a run timing without work has no `work` key at all", () => {
    const run = createRunTiming({ runId: "run_a", startedAt: T0, startedMonoMs: 0 });
    expect("work" in finalizeRunTiming(run, { wallMs: T0 + 5, monoMs: 5 })).toBe(false);
    expect("work" in summarizeRunTiming([], { startedAt: T0, endedAt: T0 + 5, durationMs: 5 })).toBe(false);
    expect(readRunTiming({ turns: [], startedAt: T0, endedAt: T0 + 5, durationMs: 5 })?.work).toBeUndefined();
  });
});

describe("work survives the session journal", () => {
  it("a turn timing re-written after the run ended keeps the run's work", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "aa-work-"));
    tempDirs.push(home);
    setHome(home);
    const sessionsDir = path.join(home, "sessions");
    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          id: "r1",
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as unknown as typeof fetch;

    const agent = new Agent({
      model: "groq/llama-3.3-70b",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
      sessionId: "work-journal",
      persist: { dir: sessionsDir },
      maxTurns: 3,
    });
    return agent.run("hello").then(() => {
      agent.close();
      const dir = sessionDirFor(sessionsDir, "work-journal");
      const journalPath = path.join(dir, "journal.ndjson");
      const lines = fs
        .readFileSync(journalPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown> & { t: string; timing?: Record<string, unknown>; turn?: Record<string, unknown> });
      const endLine = lines.find((l) => l.t === "end");
      const turnLine = lines.find((l) => l.t === "timing");
      expect(endLine?.timing).toBeDefined();
      expect(turnLine?.turn).toBeDefined();

      // The work is on the run's end line, and a settled sub-agent later re-writes one of its turns (a `timing` line AFTER the end).
      const work = { id: "run_x", startedAt: T0, endedAt: T0 + 100 * SECOND, durationMs: 100 * SECOND, activeMs: 4 * SECOND, waitingMs: 96 * SECOND, runs: 2 };
      if (endLine?.timing) endLine.timing.work = work;
      const rewritten = { ...turnLine, turn: { ...turnLine?.turn, durationMs: 1 } };
      fs.writeFileSync(journalPath, [...lines, rewritten].map((l) => JSON.stringify(l)).join("\n") + "\n");

      const loaded = loadSessionDir(dir);
      expect(loaded?.session.runs?.[0]?.timing?.work).toEqual(work);
      expect(loaded?.session.runs?.[0]?.timing?.turns[0]?.durationMs).toBe(1); // the late line did apply
    });
  });
});
