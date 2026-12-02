import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { Agent, tool } from "../src/index.ts";
import { clampToolCallId, combinedSignal, hasAuthHeader, readSseData } from "../src/providers/shared.ts";
import { bounded } from "../src/utils/provider-call.ts";
import { AssistantMessageEventStream } from "../src/streaming/event-stream.ts";
import { chatReply, recordingFetch, sseFrame } from "./helpers.ts";

// What the transport must give back when a call ends: listeners on the run's signal, the connection of a stream, timers.

const LONGER_THAN_A_TIMER = 3_000_000_000; // over 2^31 - 1 ms: a plain setTimeout would fire at once

// A signal whose listeners are counted, so a test can see what was added and taken off.
function countedSignal(): { ctrl: AbortController; live: () => number } {
  const ctrl = new AbortController();
  const listeners = new Set<unknown>();
  const sig = ctrl.signal;
  const add = sig.addEventListener.bind(sig);
  const remove = sig.removeEventListener.bind(sig);
  sig.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
    listeners.add(fn);
    add(type, fn, opts);
  }) as typeof sig.addEventListener;
  sig.removeEventListener = ((type: string, fn: EventListener) => {
    listeners.delete(fn);
    remove(type, fn);
  }) as typeof sig.removeEventListener;
  return { ctrl, live: () => listeners.size };
}

// A body that yields `chunks`, then stays open (or ends, with `close`); `cancelled` turns true when the reader cancels it.
function openBody(chunks: Uint8Array[], close = false): { body: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(chunk);
      if (close) c.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, cancelled: () => cancelled };
}

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
});

describe("combinedSignal", () => {
  test("cleanup takes its listener off the run's signal, so many requests leave none behind", () => {
    const run = countedSignal();
    for (let i = 0; i < 50; i++) combinedSignal(run.ctrl.signal, 60_000).cleanup();
    expect(run.live()).toBe(0);
    const last = combinedSignal(run.ctrl.signal, 60_000);
    last.cleanup();
    run.ctrl.abort();
    expect(last.signal?.aborted).toBe(false); // a settled request no longer follows the run
  });

  test("a timeout longer than a timer can wait is no timeout, not an immediate one", async () => {
    const run = new AbortController();
    const c = combinedSignal(run.signal, LONGER_THAN_A_TIMER);
    await Bun.sleep(5);
    expect(c.signal?.aborted).toBe(false);
    c.cleanup();
  });
});

describe("bounded", () => {
  test("an abort clears the timer at once, even when the task never settles", async () => {
    const cleared = new Set<unknown>();
    const started: unknown[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const t = realSetTimeout(fn, ms);
      started.push(t);
      return t;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((t: Parameters<typeof clearTimeout>[0]) => {
      cleared.add(t);
      realClearTimeout(t);
    }) as typeof clearTimeout;
    const ctrl = new AbortController();
    const call = bounded(() => new Promise<never>(() => {}), 60_000, ctrl.signal, { timeout: "x", aborted: "stopped" });
    ctrl.abort();
    await expect(call).rejects.toMatchObject({ name: "AbortError" });
    expect(started.length).toBe(1);
    expect(cleared.has(started[0])).toBe(true);
  });

  test("a limit longer than a timer can wait lets the task finish", async () => {
    const value = await bounded(async () => (await Bun.sleep(10), "done"), LONGER_THAN_A_TIMER, new AbortController().signal, {
      timeout: "x",
      aborted: "y",
    });
    expect(value).toBe("done");
  });
});

describe("readSseData", () => {
  const enc = new TextEncoder();

  test("a handler that throws closes the connection at once and leaves no listener", async () => {
    const { body, cancelled } = openBody([enc.encode(sseFrame({ a: 1 }))]);
    const linked = countedSignal();
    const read = readSseData(body, linked.ctrl, new AssistantMessageEventStream(), () => {
      throw new Error("bad frame");
    });
    await expect(read).rejects.toThrow("bad frame");
    expect(cancelled()).toBe(true);
    expect(linked.live()).toBe(0);
  });

  test("one event larger than 64 MB stops the stream with a ProviderError that is not retried", async () => {
    const piece = new Uint8Array(17 * 1024 * 1024).fill(0x78); // "xxx...", never ending its line
    const { body } = openBody([enc.encode("data: "), piece, piece, piece, piece], true); // ends, so without the cap the event would reach the handler
    const seen: string[] = [];
    const read = readSseData(body, new AbortController(), new AssistantMessageEventStream(), (d) => seen.push(d));
    await expect(read).rejects.toMatchObject({ name: "ProviderError", retryable: false });
    expect(seen).toEqual([]);
  });
});

describe("custom endpoints and ids", () => {
  test("a key header of any provider counts as auth: no missing-key error and no Authorization header", async () => {
    for (const name of ["x-api-key", "API-Key", "x-goog-api-key", "Authorization", "cf-aig-authorization"])
      expect(hasAuthHeader({ [name]: "k" })).toBe(true);
    expect(hasAuthHeader({ "x-api-key": "  " })).toBe(false);
    expect(hasAuthHeader({ "x-request-id": "k" })).toBe(false);
    const net = recordingFetch(() => chatReply("hi"));
    const agent = new Agent({
      model: "acme-gateway/m",
      baseUrl: "https://gateway.example/v1",
      headers: { "x-api-key": "gateway-key" },
      fetch: net.fn,
      runRetries: 0,
      maxTurns: 1,
    });
    expect((await agent.run("hello")).text).toBe("hi");
    expect(net.calls[0]?.headers["x-api-key"]).toBe("gateway-key");
    expect(net.calls[0]?.headers["authorization"]).toBeUndefined();
  });

  test("tool-call ids: a pipe becomes _ plus a hash, and two long ids that share their start stay apart", () => {
    expect(clampToolCallId("call_1|item_2")).toMatch(/^call_1_item_2_[0-9a-f]{8}$/);
    expect(clampToolCallId("call_1_item_2")).toBe("call_1_item_2"); // a valid id is sent as it is, so the two stay apart
    const a = clampToolCallId(`${"c".repeat(45)}|a`);
    const b = clampToolCallId(`${"c".repeat(45)}|b`);
    expect(a.length).toBe(40);
    expect(a).not.toBe(b);
  });
});

describe("limits longer than a timer can wait", () => {
  // Answers 20 ms late, so a timer that fires at once would win the race.
  const slowly = (inner: typeof fetch): typeof fetch =>
    (async (url: string, init?: RequestInit) => (await Bun.sleep(20), inner(url, init))) as unknown as typeof fetch;

  const toolTurn = () =>
    new Response(
      JSON.stringify({
        id: "c",
        choices: [
          {
            message: { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "slow", arguments: "{}" } }] },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200 }
    );

  test("a request and a tool with such a limit run to the end instead of timing out at once", async () => {
    const slow = tool({
      name: "slow",
      description: "waits a little",
      input: z.object({}),
      timeoutMs: LONGER_THAN_A_TIMER,
      execute: async () => (await Bun.sleep(10), "tool finished"),
    });
    const net = recordingFetch(toolTurn, () => chatReply("all done"));
    const agent = new Agent({
      model: "acme-timers/m",
      apiKey: "k",
      baseUrl: "https://timers.example/v1",
      tools: { slow },
      fetch: slowly(net.fn),
      runRetries: 0,
      maxTurns: 3,
      limits: { requestTimeoutMs: LONGER_THAN_A_TIMER },
    });
    expect((await agent.run("go")).text).toBe("all done");
    const toolMessage = (net.calls[1]?.body.messages as Array<{ role: string; content: string }>).find((m) => m.role === "tool");
    expect(toolMessage?.content).toContain("tool finished");
  });

  test("a stream with such first-byte and idle limits is not cut", async () => {
    const stream = () =>
      new Response(
        sseFrame({ id: "s", choices: [{ delta: { content: "streamed" } }] }) +
          sseFrame({ id: "s", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) +
          "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    const agent = new Agent({
      model: "acme-timers/m",
      apiKey: "k",
      baseUrl: "https://timers.example/v1",
      fetch: slowly(recordingFetch(stream).fn),
      maxTurns: 1,
      limits: { firstByteTimeoutMs: LONGER_THAN_A_TIMER, streamIdleTimeoutMs: LONGER_THAN_A_TIMER },
    });
    const s = agent.stream("go");
    for await (const _ of s) {
      // drain
    }
    expect((await s.result()).text).toBe("streamed");
  });
});
