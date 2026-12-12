import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { Agent } from "../src/agent/agent.ts";
import { tool } from "../src/tools/tool.ts";
import { setHome } from "../src/utils/home.ts";
import { resetGovernor, setGovernorLimits } from "../src/agent/governor.ts";
import type { AgentTurnEvent } from "../src/types/agent.ts";
import type { RunTimingTrace } from "../src/types/timing.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const tempHomes: string[] = [];
const originalHome = process.cwd();

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-loop-timing-"));
  tempHomes.push(dir);
  setHome(dir);
  return dir;
}

afterEach(() => {
  resetGovernor();
  setHome(path.join(originalHome, ".agent-accel"));
  for (const dir of tempHomes.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function timedSseResponse(chunks: Array<{ delayMs: number; frame: string }>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const c of chunks) {
        if (c.delayMs > 0) await sleep(c.delayMs);
        controller.enqueue(encoder.encode(c.frame));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const sse = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`;

describe("loop per-turn and LLM timing", () => {
  it("captures thinking, output, firstByte, hook, and tool timings in streamAgentLoop", async () => {
    makeTempHome();
    let callNum = 0;
    const fetchMock = (async () => {
      callNum++;
      if (callNum === 1) {
        return timedSseResponse([
          { delayMs: 15, frame: sse({ id: "c1", choices: [{ delta: { reasoning_content: "think..." } }] }) },
          { delayMs: 25, frame: sse({ id: "c1", choices: [{ delta: { reasoning_content: "more" } }] }) },
          {
            delayMs: 25,
            frame: sse({ id: "c1", choices: [{ delta: { content: "Calling ping." } }] }),
          },
          {
            delayMs: 20,
            frame: sse({
              id: "c1",
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, id: "tc1", type: "function", function: { name: "ping", arguments: "{}" } }],
                  },
                },
              ],
            }),
          },
          {
            delayMs: 0,
            frame: sse({
              id: "c1",
              choices: [{ delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
            }),
          },
          { delayMs: 0, frame: "data: [DONE]\n\n" },
        ]);
      }
      return timedSseResponse([
        { delayMs: 15, frame: sse({ id: "c2", choices: [{ delta: { content: "All " } }] }) },
        { delayMs: 20, frame: sse({ id: "c2", choices: [{ delta: { content: "done" } }] }) },
        {
          delayMs: 0,
          frame: sse({
            id: "c2",
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
          }),
        },
        { delayMs: 0, frame: "data: [DONE]\n\n" },
      ]);
    }) as unknown as typeof fetch;

    const ping = tool({
      name: "ping",
      description: "pings",
      input: z.object({}),
      execute: async () => {
        await sleep(25);
        return "pong";
      },
    });

    const turnsSeen: AgentTurnEvent[] = [];
    const agent = new Agent({
      model: "groq/llama-3.3-70b",
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
      tools: { ping },
      hooks: {
        beforeRequest: async () => {
          await sleep(10);
          return undefined;
        },
        beforeTool: async () => {
          await sleep(10);
          return undefined;
        },
        afterTool: async () => {
          await sleep(10);
          return undefined;
        },
      },
    });

    const s = agent.stream("Run ping", { onTurn: (t) => turnsSeen.push(t) });
    const res = await s.result();

    expect(res.text).toBe("All done");
    expect(turnsSeen).toHaveLength(2);
    expect(turnsSeen[0]?.timing?.tools[0]?.status).toBe("succeeded");

    const timing = res.timing;
    expect(timing).toBeDefined();
    expect(timing?.runId).toBeString();
    expect(timing?.turns).toHaveLength(2);
    expect(timing?.setupMs).toBeGreaterThanOrEqual(0);
    expect(timing?.totalFirstByteMs).toBeGreaterThanOrEqual(20);
    expect(timing?.totalThinkingMs).toBeGreaterThanOrEqual(35);
    expect(timing?.totalOutputMs).toBeGreaterThanOrEqual(30);
    expect(timing?.totalLlmMs).toBeGreaterThanOrEqual(90);
    expect(timing?.totalToolsMs).toBeGreaterThanOrEqual(35);
    // 2x beforeRequest (~20ms) + beforeTool (~10ms) + afterTool (~10ms)
    expect(timing?.totalHookMs).toBeGreaterThanOrEqual(30);
    expect(timing?.turns[0]?.thinkingMs).toBeGreaterThanOrEqual(35);
    expect(timing?.turns[0]?.outputMs).toBeGreaterThanOrEqual(15);
    expect(timing?.turns[0]?.toolBatchMs).toBeGreaterThanOrEqual(35);
    expect(timing?.turns[1]?.thinkingMs).toBeUndefined();
    expect(timing?.turns[1]?.toolBatchMs).toBeUndefined();
  });

  it("captures per-turn, hook, tool, and yield timing in runAgentLoop", async () => {
    makeTempHome();
    let callNum = 0;
    const fetchMock = (async () => {
      callNum++;
      await sleep(20);
      if (callNum === 1) {
        return new Response(
          JSON.stringify({
            id: "r1",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [{ id: "tc1", type: "function", function: { name: "work", arguments: "{}" } }],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          id: "r2",
          choices: [{ message: { role: "assistant", content: callNum === 2 ? "step 1" : "step 2" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const work = tool({
      name: "work",
      description: "works",
      input: z.object({}),
      execute: async () => {
        await sleep(20);
        return "done";
      },
    });

    let yielded = false;
    const turnsSeen: AgentTurnEvent[] = [];
    const agent = new Agent({
      model: "groq/llama-3.3-70b",
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
      tools: { work },
      hooks: {
        beforeRequest: async () => {
          await sleep(10);
          return undefined;
        },
        onYield: async () => {
          if (yielded) return undefined;
          yielded = true;
          await sleep(15);
          return { continue: "one more" };
        },
      },
    });

    const res = await agent.run("go", { onTurn: (t) => turnsSeen.push(t) });
    expect(res.text).toBe("step 2");
    expect(turnsSeen).toHaveLength(3);
    expect(res.timing).toBeDefined();
    expect(res.timing?.turns).toHaveLength(3);
    expect(res.timing?.totalLlmMs).toBeGreaterThanOrEqual(45);
    expect(res.timing?.totalToolsMs).toBeGreaterThanOrEqual(15);
    // 3x beforeRequest (~30ms) + 1x onYield (~15ms)
    expect(res.timing?.totalHookMs).toBeGreaterThanOrEqual(35);
    expect(res.timing?.turns[1]?.onYieldHookMs).toBeGreaterThanOrEqual(10);
  });

  it("tracks provider concurrency wait and attaches partial timing on failure", async () => {
    makeTempHome();
    setGovernorLimits({ perProvider: { groq: 1 } });
    let calls = 0;
    const fetchMock = (async () => {
      calls++;
      await sleep(30);
      if (calls === 3) {
        return new Response(JSON.stringify({ error: { message: "bad request" } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          id: `r${calls}`,
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const a1 = new Agent({
      model: "groq/llama-3.3-70b",
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
      runRetries: 0,
    });
    const a2 = new Agent({
      model: "groq/llama-3.3-70b",
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
      runRetries: 0,
    });

    const [r1, r2] = await Promise.all([a1.run("one"), a2.run("two")]);
    expect(r1.timing?.totalConcurrencyWaitMs ?? 0).toBeGreaterThanOrEqual(0);
    expect(r2.timing?.totalConcurrencyWaitMs).toBeGreaterThanOrEqual(20);

    let caught: unknown;
    try {
      await a1.run("fail");
    } catch (err) {
      caught = err;
    }
    const partialTiming = (caught as { partial?: { timing?: RunTimingTrace } } | undefined)?.partial?.timing;
    expect(partialTiming).toBeDefined();
    expect(partialTiming?.turns).toHaveLength(1);
    expect(partialTiming?.durationMs).toBeGreaterThanOrEqual(20);
  });
});
