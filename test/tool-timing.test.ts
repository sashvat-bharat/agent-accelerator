import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { tool } from "../src/tools/tool.ts";
import { executeToolCalls, makeRepeatBlockedResult } from "../src/tools/executor.ts";
import { TRUNCATED_ARGS_KEY } from "../src/types/tool.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("tool execution timing", () => {
  it("records beforeTool, afterTool, semaphore wait, and attempt timing on success", async () => {
    const work = tool({
      name: "work",
      description: "runs work",
      input: z.object({ x: z.number() }),
      execute: async ({ x }) => {
        await sleep(25);
        return { y: x + 1 };
      },
    });

    const [res] = await executeToolCalls({
      tools: { work },
      toolCalls: [{ id: "c1", name: "work", arguments: { x: 1 } }],
      hooks: {
        beforeTool: async () => {
          await sleep(15);
          return undefined;
        },
        afterTool: async () => {
          await sleep(15);
          return undefined;
        },
      },
    });

    expect(res?.isError).toBe(false);
    expect(res?.timing).toBeDefined();
    expect(res?.timing?.status).toBe("succeeded");
    expect(res?.timing?.beforeToolHookMs).toBeGreaterThanOrEqual(10);
    expect(res?.timing?.afterToolHookMs).toBeGreaterThanOrEqual(10);
    expect(res?.timing?.concurrencyWaitMs).toBeGreaterThanOrEqual(0);
    expect(res?.timing?.attempts).toHaveLength(1);
    expect(res?.timing?.attempts[0]?.attempt).toBe(1);
    expect(res?.timing?.attempts[0]?.status).toBe("ok");
    expect(res?.timing?.attempts[0]?.durationMs).toBeGreaterThanOrEqual(20);
    expect(res?.timing?.durationMs).toBeGreaterThanOrEqual(45);
  });

  it("records every retry attempt separately", async () => {
    let count = 0;
    const flaky = tool({
      name: "flaky",
      description: "fails transiently once",
      input: z.object({}),
      idempotent: true,
      maxAttempts: 2,
      execute: async () => {
        count++;
        await sleep(10);
        if (count === 1) throw Object.assign(new Error("busy"), { status: 503 });
        return "ok";
      },
    });

    const [res] = await executeToolCalls({
      tools: { flaky },
      toolCalls: [{ id: "c2", name: "flaky", arguments: {} }],
    });

    expect(res?.isError).toBe(false);
    expect(res?.timing?.status).toBe("succeeded");
    expect(res?.timing?.attempts).toHaveLength(2);
    expect(res?.timing?.attempts[0]?.attempt).toBe(1);
    expect(res?.timing?.attempts[0]?.status).toBe("error");
    expect(res?.timing?.attempts[1]?.attempt).toBe(2);
    expect(res?.timing?.attempts[1]?.status).toBe("ok");
  });

  it("tracks maxConcurrency wait separately from attempt duration", async () => {
    const serial = tool({
      name: "serial",
      description: "one at a time",
      input: z.object({ n: z.number() }),
      maxConcurrency: 1,
      execute: async ({ n }) => {
        await sleep(35);
        return n;
      },
    });

    const results = await executeToolCalls({
      tools: { serial },
      toolCalls: [
        { id: "s1", name: "serial", arguments: { n: 1 } },
        { id: "s2", name: "serial", arguments: { n: 2 } },
      ],
    });

    const first = results[0]?.timing;
    const second = results[1]?.timing;
    expect(first?.status).toBe("succeeded");
    expect(second?.status).toBe("succeeded");
    expect(second?.concurrencyWaitMs).toBeGreaterThanOrEqual(25);
    expect(second?.attempts[0]?.durationMs).toBeGreaterThanOrEqual(25);
    expect(second?.durationMs).toBeGreaterThanOrEqual(55);
  });

  it("records timeout, abort, stop, and blocked statuses", async () => {
    const slow = tool({
      name: "slow",
      description: "times out",
      input: z.object({}),
      timeoutMs: 20,
      execute: async () => {
        await sleep(100);
        return "late";
      },
    });

    const [timedOut] = await executeToolCalls({
      tools: { slow },
      toolCalls: [{ id: "t1", name: "slow", arguments: {} }],
    });
    expect(timedOut?.timing?.status).toBe("timed_out");
    expect(timedOut?.timing?.attempts[0]?.status).toBe("timeout");

    const ac = new AbortController();
    const waitAbort = tool({
      name: "waitAbort",
      description: "aborts",
      input: z.object({}),
      execute: async () => {
        await sleep(100);
        return "done";
      },
    });
    setTimeout(() => ac.abort(), 15);
    const [aborted] = await executeToolCalls({
      tools: { waitAbort },
      toolCalls: [{ id: "a1", name: "waitAbort", arguments: {} }],
      signal: ac.signal,
    });
    expect(aborted?.timing?.status).toBe("aborted");
    expect(aborted?.timing?.attempts[0]?.status).toBe("aborted");

    const stopper = tool({
      name: "stopper",
      description: "stops run",
      input: z.object({}),
      execute: (_input, ctx) => ctx.stop("denied"),
    });
    const [stopped] = await executeToolCalls({
      tools: { stopper },
      toolCalls: [{ id: "st1", name: "stopper", arguments: {} }],
    });
    expect(stopped?.stopped).toBe(true);
    expect(stopped?.timing?.status).toBe("stopped");
    expect(stopped?.timing?.attempts[0]?.status).toBe("stopped");

    const blockedCalls = await executeToolCalls({
      tools: { stopper },
      toolCalls: [
        { id: "b1", name: "missing", arguments: {} },
        { id: "b2", name: "stopper", arguments: { [TRUNCATED_ARGS_KEY]: "{bad" } },
      ],
    });
    expect(blockedCalls[0]?.timing?.status).toBe("blocked");
    expect(blockedCalls[0]?.timing?.attempts).toEqual([]);
    expect(blockedCalls[1]?.timing?.status).toBe("blocked");
    expect(blockedCalls[1]?.timing?.attempts).toEqual([]);

    const repeated = makeRepeatBlockedResult({ id: "r1", name: "stopper", arguments: {} });
    expect(repeated.timing?.status).toBe("blocked");
  });
});
