import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { Agent, tool } from "../src/index.ts";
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
});
