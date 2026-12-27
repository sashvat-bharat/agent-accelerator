import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { Agent, agentToTool, tool } from "../src/index.ts";
import { mergeSubagentTraces, trackSubAgent } from "../src/agent/agent-tracking.ts";
import { isSubagentResult } from "../src/tools/subagent-result.ts";
import { createSubagentsTool } from "../src/agent/subagents-tool.ts";
import { sseFrame } from "./helpers.ts";

// A worker's live trace keeps each turn in a step of its own: what turn 2 streams never lands on turn 1's step, no step
// stays partial once its turn finished, and a finished step keeps at most 2,000 characters.
const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
// One streamed turn: its thinking, its text, then a `lookup` call or the end.
const turn = (thinking: string, text: string, callTool: boolean): Response =>
  new Response(
    sseFrame({ id: "r", choices: [{ delta: { reasoning_content: thinking } }] }) +
      sseFrame({ id: "r", choices: [{ delta: { content: text } }] }) +
      (callTool
        ? sseFrame({ id: "r", choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }] } }] })
        : "") +
      sseFrame({ id: "r", choices: [{ delta: {}, finish_reason: callTool ? "tool_calls" : "stop" }], usage }) +
      "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
const long = `found ${"x".repeat(2500)}`;
const longThinking = `check ${"y".repeat(2500)}`;
// A parent whose worker looks something up in its first turn and answers in its second.
const parent = () =>
  new Agent({
    model: "groq/p",
    apiKey: "k",
    baseUrl: "https://example.test/v1",
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const answered = body.messages.some((m: { role: string }) => m.role === "tool");
      return answered ? turn(longThinking, long, false) : turn("plan", "looking", true);
    }) as unknown as typeof fetch,
    dynamicSubagents: { model: "groq/w", maxSpawn: 2, tools: { lookup: tool({ description: "d", input: z.object({}), execute: () => "x" }) } },
  });

describe("a worker's live trace", () => {
  it("keeps each turn in its own step, finished and cut to 2,000 characters", async () => {
    const lead = parent();
    const launch = await lead.workers.spawn({ name: "R", instructions: "i", task: "find x", tools: ["lookup"] });
    const r = await lead.workers.wait(launch.id);
    expect(r.error).toBeUndefined();
    const steps = lead.track(r.metadata.trackingId ?? "")?.steps ?? [];
    expect(steps.map((s) => [s.turn, s.type, s.partial ?? false])).toEqual([
      [1, "assistant", false],
      [1, "tool_call", false],
      [1, "tool_result", false],
      [2, "assistant", false],
    ]);
    expect([steps[0]?.text, steps[0]?.thinking]).toEqual(["looking", "plan"]);
    expect([steps[3]?.text, steps[3]?.thinking]).toEqual([long.slice(0, 2000), longThinking.slice(0, 2000)]);
  });

  it("streams each turn's text and thinking on their own, without the turns before", async () => {
    const seen: Array<{ partialText?: string; partialThinking?: string }> = [];
    const lead = parent();
    await lead.workers.spawn(
      { name: "R", instructions: "i", task: "find x", tools: ["lookup"] },
      { onSubagentEvent: (e) => seen.push({ partialText: e.partialText, partialThinking: e.partialThinking }) }
    );
    await lead.workers.waitAll();
    expect(seen).toEqual([
      { partialText: undefined, partialThinking: "plan" },
      { partialText: "looking", partialThinking: "plan" },
      { partialText: undefined, partialThinking: longThinking },
      { partialText: long, partialThinking: longThinking },
    ]);
  });

  it("keeps error status on failed traces and finds them by display id", () => {
    const lead = parent();
    const raw = "0123456789abcdef0123456789abcdef";
    const displayId = `R-${raw}`;
    lead.subagentTraces[raw] = {
      trackingId: raw,
      name: "R",
      sessionId: "s-1",
      parentSessionId: lead.sessionId,
      status: "error",
      task: "work",
      turns: 1,
      steps: [],
      error: "boom",
    };

    mergeSubagentTraces(lead, [
      {
        name: "R",
        task: "work",
        model: "groq/w",
        provider: "groq",
        durationMs: 10,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        turns: 1,
        text: "",
        trackingId: displayId,
        sessionId: "s-1",
        parentSessionId: lead.sessionId,
        isError: true,
        error: "boom",
      },
    ]);
    expect(trackSubAgent(lead, displayId)?.status).toBe("error");
    expect(trackSubAgent(lead, displayId)?.error).toBe("boom");

    // Merging a metadata record without isError must not overwrite an existing error status.
    mergeSubagentTraces(lead, [
      {
        name: "R",
        task: "work",
        model: "groq/w",
        provider: "groq",
        durationMs: 10,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        turns: 1,
        text: "",
        trackingId: displayId,
        sessionId: "s-1",
        parentSessionId: lead.sessionId,
      },
    ]);
    expect(trackSubAgent(lead, displayId)?.status).toBe("error");
  });

  it("marks failed standalone agentToTool and failed subagents launch results as errors", async () => {
    const failing = new Agent({
      model: "groq/w",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      fetch: (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch,
    });
    const standalone = agentToTool(failing);
    const out = await standalone.execute(
      { task: "hi" },
      { toolCallId: "c1", sessionId: "s1", log: () => {}, stop: (r) => { throw new Error(r); } }
    );
    expect(isSubagentResult(out) && out.isError).toBe(true);

    const lead = parent();
    const spawnSpy = (lead.workers as unknown as { spawn: () => Promise<unknown> }).spawn;
    (lead.workers as unknown as { spawn: () => Promise<unknown> }).spawn = async () => ({
      id: "R-1234",
      name: "R",
      taskId: "t-1",
      status: "failed",
      text: "",
      error: "crashed",
    });
    try {
      const subTool = createSubagentsTool(lead);
      const launchOut = await subTool.execute(
        { command: "spawn", name: "R", task: "hi" },
        { toolCallId: "c2", sessionId: "s1", log: () => {}, stop: (r) => { throw new Error(r); } }
      );
      expect(isSubagentResult(launchOut) && launchOut.isError).toBe(true);
    } finally {
      (lead.workers as unknown as { spawn: () => Promise<unknown> }).spawn = spawnSpy;
    }
  });
});
