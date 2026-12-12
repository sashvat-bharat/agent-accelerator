import { describe, it, expect } from "bun:test";
import {
  beginTurnTiming,
  createRunTiming,
  elapsedSince,
  finalizeRunTiming,
  finalizeTurnTiming,
  readRunTiming,
  readTurnTiming,
  recordTurnTiming,
  roundDurationMs,
} from "../src/session/timing.ts";
import { AgentResponse } from "../src/types/response.ts";
import type { RunTimingTrace } from "../src/types/timing.ts";

describe("timing helpers", () => {
  it("clamps invalid or negative durations and rounds to two decimals", () => {
    expect(roundDurationMs(-5)).toBe(0);
    expect(roundDurationMs(Number.NaN)).toBe(0);
    expect(roundDurationMs(Number.POSITIVE_INFINITY)).toBe(0);
    expect(roundDurationMs(12.3456)).toBe(12.35);
    expect(elapsedSince(100, 145.678)).toBe(45.68);
    expect(elapsedSince(200, 150)).toBe(0);
  });

  it("aggregates multi-turn LLM, thinking, output, hook, tool, persist, and sub-agent timings", () => {
    const run = createRunTiming({
      runId: "run_1",
      sessionId: "sess_1",
      setupMs: 4.5,
      startedAt: 1_000,
      startedMonoMs: 100,
    });

    const t1 = beginTurnTiming(1, { wallMs: 1_005, monoMs: 105 });
    t1.beforeRequestHookMs = 2.25;
    t1.concurrencyWaitMs = 10;
    t1.providerRequestMs = 200;
    t1.firstByteMs = 25;
    t1.thinkingMs = 90;
    t1.outputMs = 85;
    t1.toolBatchMs = 150;
    t1.persistMs = 3.5;
    t1.tools.push({
      id: "call_1",
      name: "search",
      startedAt: 1_210,
      endedAt: 1_360,
      durationMs: 150,
      beforeToolHookMs: 4,
      concurrencyWaitMs: 12,
      afterToolHookMs: 6,
      attempts: [{ attempt: 1, startedAt: 1_226, durationMs: 128, status: "ok" }],
      status: "succeeded",
      backgroundTaskId: "bg_1",
    });
    t1.subagents.push(
      {
        workerId: "w1",
        taskId: "bg_1",
        name: "researcher",
        startedAt: 1_230,
        endedAt: 1_800,
        launchDurationMs: 3,
        durationMs: 570,
        thinkingMs: 120,
        outputMs: 250,
        toolsMs: 200,
        status: "completed",
      },
      {
        workerId: "w2",
        name: "writer",
        startedAt: 1_235,
        launchDurationMs: 4.5,
        status: "running",
      }
    );
    const finalizedT1 = finalizeTurnTiming(t1, { wallMs: 1_365, monoMs: 465 });
    expect(finalizedT1.durationMs).toBe(360);
    expect(finalizedT1.onYieldHookMs).toBeUndefined();
    recordTurnTiming(run, finalizedT1);

    const t2 = beginTurnTiming(2, { wallMs: 1_370, monoMs: 470 });
    t2.providerRequestMs = 100;
    t2.firstByteMs = 15;
    t2.outputMs = 85;
    t2.onYieldHookMs = 1.5;
    const finalizedT2 = finalizeTurnTiming(t2, { wallMs: 1_475, monoMs: 575 });
    expect(finalizedT2.thinkingMs).toBeUndefined();
    expect(finalizedT2.toolBatchMs).toBeUndefined();
    recordTurnTiming(run, finalizedT2);

    const trace: RunTimingTrace = finalizeRunTiming(run, { wallMs: 1_480, monoMs: 580 });
    expect(trace.runId).toBe("run_1");
    expect(trace.sessionId).toBe("sess_1");
    expect(trace.durationMs).toBe(480);
    expect(trace.setupMs).toBe(4.5);
    expect(trace.totalLlmMs).toBe(300);
    expect(trace.totalConcurrencyWaitMs).toBe(10);
    expect(trace.totalFirstByteMs).toBe(40);
    expect(trace.totalThinkingMs).toBe(90);
    expect(trace.totalOutputMs).toBe(170);
    expect(trace.totalToolsMs).toBe(150);
    // Completed sub-agent uses durationMs (570); still-running one falls back to launchDurationMs (4.5).
    expect(trace.totalSubagentsMs).toBe(574.5);
    // Turn 1 beforeRequest (2.25) + tool before (4) + tool after (6) + Turn 2 onYield (1.5)
    expect(trace.totalHookMs).toBe(13.75);
    expect(trace.totalPersistMs).toBe(3.5);
    expect(trace.turns).toHaveLength(2);
  });

  it("reads persisted timing traces defensively", () => {
    expect(readRunTiming(null)).toBeUndefined();
    expect(readRunTiming({ turns: "not-array" })).toBeUndefined();
    expect(readTurnTiming({ turn: "bad" })).toBeUndefined();

    const parsed = readRunTiming({
      runId: "r1",
      startedAt: 100,
      endedAt: 250,
      durationMs: 150,
      setupMs: -3,
      turns: [
        {
          turn: 1.9,
          startedAt: 100,
          endedAt: 250,
          durationMs: 150,
          providerRequestMs: 80,
          thinkingMs: 30,
          outputMs: 50,
          tools: [
            {
              id: "t1",
              name: "ping",
              startedAt: 180,
              endedAt: 240,
              durationMs: 60,
              beforeToolHookMs: 5,
              status: "unknown_status",
              attempts: [{ attempt: 0, startedAt: 185, durationMs: 50, status: "weird" }],
            },
            { bad: true },
          ],
          subagents: [{ workerId: "w1", name: "a", startedAt: 185, launchDurationMs: 2, status: "invalid" }],
        },
        { bad: true },
      ],
    });

    expect(parsed).toBeDefined();
    expect(parsed?.setupMs).toBeUndefined();
    expect(parsed?.turns).toHaveLength(1);
    expect(parsed?.turns[0]?.turn).toBe(1);
    expect(parsed?.turns[0]?.tools).toHaveLength(1);
    expect(parsed?.turns[0]?.tools[0]?.status).toBe("failed");
    expect(parsed?.turns[0]?.tools[0]?.attempts[0]?.attempt).toBe(1);
    expect(parsed?.turns[0]?.tools[0]?.attempts[0]?.status).toBe("error");
    expect(parsed?.turns[0]?.subagents[0]?.status).toBe("running");
    expect(parsed?.totalLlmMs).toBe(80);
    expect(parsed?.totalThinkingMs).toBe(30);
    expect(parsed?.totalOutputMs).toBe(50);
    expect(parsed?.totalHookMs).toBe(5);
    expect(parsed?.totalSubagentsMs).toBe(2);
  });

  it("includes timing in AgentResponse.toJSON only when set", () => {
    const base = {
      text: "ok",
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      model: "groq/llama",
      provider: "groq",
      durationMs: 50,
      raw: {
        request: { url: "https://example.test", method: "POST", headers: {}, body: {} },
        response: { status: 200, statusText: "OK", headers: {}, body: {} },
      },
    };
    const withoutTiming = new AgentResponse(base);
    expect("timing" in withoutTiming.toJSON()).toBe(false);

    const run = createRunTiming({ runId: "r1", startedAt: 10, startedMonoMs: 10 });
    const timing = finalizeRunTiming(run, { wallMs: 60, monoMs: 60 });
    const withTiming = new AgentResponse({ ...base, timing });
    expect(withTiming.timing).toEqual(timing);
    expect(withTiming.toJSON().timing).toEqual(timing);
  });
});
