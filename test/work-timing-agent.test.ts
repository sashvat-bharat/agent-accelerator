import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentResponse, type WorkTimingTrace } from "../src/index.ts";
import { BackgroundWakeController, type BackgroundWakeHost } from "../src/agent/background-wake.ts";
import { DEFAULT_PROMPTS } from "../src/prompts/prompts.ts";
import { RUN_RETRY_DELAYS_MS } from "../src/agent/agent.ts";
import { loadSessionDir, sessionDirFor } from "../src/session/store.ts";
import { clearInteractionChains } from "../src/providers/google.ts";
import { clearSessionRouting } from "../src/providers.ts";
import { sseFrame } from "./helpers.ts";

const tempDirs: string[] = [];
const realDelays = [...RUN_RETRY_DELAYS_MS];
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  clearInteractionChains();
  clearSessionRouting();
  RUN_RETRY_DELAYS_MS.splice(0, RUN_RETRY_DELAYS_MS.length, ...realDelays);
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };

function reply(body: Record<string, unknown>, text: string): Response {
  if (body.stream) {
    return new Response(
      sseFrame({ id: "r", choices: [{ delta: { content: text } }] }) +
        sseFrame({ id: "r", choices: [{ delta: {}, finish_reason: "stop" }], usage }) +
        "data: [DONE]\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  }
  return new Response(
    JSON.stringify({ id: "r", choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], usage }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function spawnReply(body: Record<string, unknown>, tasks: string[]): Response {
  const calls = tasks.map((task, i) => ({
    id: `call_${i}`,
    name: "subagents",
    args: { command: "spawn", name: `analyst-${i}`, instructions: "Analyze.", task },
  }));
  if (body.stream) {
    return new Response(
      calls
        .map((c, index) =>
          sseFrame({
            id: "r",
            choices: [{ delta: { tool_calls: [{ index, id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }] } }],
          })
        )
        .join("") +
        sseFrame({ id: "r", choices: [{ delta: {}, finish_reason: "tool_calls" }], usage }) +
        "data: [DONE]\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  }
  return new Response(
    JSON.stringify({
      id: "r",
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })),
          },
        },
      ],
      usage,
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

interface Script {
  /** Holds a worker's answer back until this resolves (by the worker's task text). */
  workerGate?: (task: string) => Promise<void>;
  /** A main-model request whose prompt contains this text never answers until it is aborted. */
  hang?: string;
  /** Makes every main-model answer take this long. */
  slowMs?: number;
  /** Fails the first main-model request with this HTTP status. */
  failFirst?: number;
}

// A fake provider: the main model starts workers for a prompt that begins with "research", answers the tool results with an acknowledgement, writes a summary when a worker's result arrives, and answers anything else with plain text.
function makeAgent(script: Script, extra: Record<string, unknown> = {}): { agent: Agent; wakes: Promise<AgentResponse>[] } {
  let failed = false;
  const fetchMock = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const messages = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
    const prompt = String([...messages].reverse().find((m) => m.role === "user")?.content ?? "");
    if (body.model === "worker-m") {
      await script.workerGate?.(prompt);
      return reply(body, `findings for ${prompt}`);
    }
    if (script.failFirst && !failed) {
      failed = true;
      return new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: script.failFirst, headers: { "content-type": "application/json" } });
    }
    if (script.hang && prompt.includes(script.hang)) {
      await new Promise<void>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      });
    }
    if (script.slowMs) await sleep(script.slowMs);
    if (messages[messages.length - 1]?.role === "tool") return reply(body, "Started in the background.");
    if (prompt.includes("[worker ")) return reply(body, "Summary of the findings.");
    if (prompt.startsWith("research")) return spawnReply(body, prompt.includes("two") ? ["task A", "task B"] : ["task A"]);
    return reply(body, `answer to: ${prompt}`);
  }) as unknown as typeof fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-work-agent-"));
  tempDirs.push(dir);
  const wakes: Promise<AgentResponse>[] = [];
  const agent = new Agent({
    model: "compat/main-m",
    apiKey: "k",
    baseUrl: "https://example.test/v1",
    fetch: fetchMock,
    persist: { dir },
    dynamicSubagents: { model: "compat/worker-m" },
    onWake: (stream) => {
      const result = stream.result();
      result.catch(() => {}); // a failing wake run is checked by the test that makes one
      wakes.push(result);
    },
    ...extra,
  });
  return { agent, wakes };
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a value");
  return value;
}
const workOf = (res: AgentResponse): WorkTimingTrace => must(must(res.timing).work);

describe("the work span of an agent", () => {
  it("a run with no background work is one piece of work of its own", async () => {
    const { agent } = makeAgent({});
    try {
      const res = await agent.run("hello");
      const work = workOf(res);
      expect(work.id).toBe(must(agent.timings()[0]).runId!);
      expect(work.runs).toBe(1);
      expect(work.endedAt).toBeDefined();
      expect(must(work.durationMs)).toBeGreaterThanOrEqual(must(res.timing).durationMs);
      expect(must(work.waitingMs)).toBeLessThan(100); // only the setup before the loop starts
    } finally {
      agent.close();
    }
  });

  it("the deep-research case: the final answer reports the whole time, not only its own run", async () => {
    const gate = deferred();
    const { agent, wakes } = makeAgent({ workerGate: () => gate.promise });
    try {
      const ack = await agent.run("research the market");
      const open = workOf(ack);
      // The acknowledgement run ended with "stop", but a sub-agent is still working: the clock keeps going.
      expect(ack.finishReason).toBe("stop");
      expect(open.endedAt).toBeUndefined();
      expect(open.durationMs).toBeUndefined();
      expect(open.runs).toBe(1);

      await sleep(250); // the sub-agent works
      gate.resolve();
      await agent.waitForIdle();

      expect(wakes).toHaveLength(1);
      const final = await must(wakes[0]);
      const work = workOf(final);
      expect(work.id).toBe(open.id); // same piece of work as the acknowledgement
      expect(work.startedAt).toBe(open.startedAt);
      expect(work.runs).toBe(2);
      expect(work.endedAt).toBeDefined();
      // The final run itself was short; the work took at least as long as the wait.
      expect(must(work.durationMs)).toBeGreaterThanOrEqual(250);
      expect(must(final.timing).durationMs).toBeLessThan(must(work.durationMs));
      expect(must(work.waitingMs)).toBeGreaterThanOrEqual(200);
      expect(work.activeMs + must(work.waitingMs)).toBeCloseTo(must(work.durationMs), 1);

      // Every run of the work now shows the final figure; the answer handed out earlier was not rewritten.
      const saved = agent.timings();
      expect(saved).toHaveLength(2);
      expect(saved[0]?.work).toEqual(work);
      expect(saved[1]?.work).toEqual(work);
      expect(open.endedAt).toBeUndefined();
    } finally {
      agent.close();
    }
  });

  it("stays open until the LAST of two sub-agents has been answered", async () => {
    const gates = { "task A": deferred(), "task B": deferred() };
    const { agent, wakes } = makeAgent({ workerGate: (task) => gates[task as keyof typeof gates].promise });
    try {
      await agent.run("research this with two workers");
      gates["task A"].resolve();
      for (let i = 0; i < 100 && wakes.length < 1; i++) await sleep(10);
      const first = await must(wakes[0]);
      // One answer was written, but the second sub-agent still works: not the end yet.
      expect(workOf(first).endedAt).toBeUndefined();
      expect(workOf(first).runs).toBe(2);

      await sleep(100);
      gates["task B"].resolve();
      await agent.waitForIdle();
      expect(wakes).toHaveLength(2);
      const last = workOf(await must(wakes[1]));
      expect(last.endedAt).toBeDefined();
      expect(last.runs).toBe(3);
      expect(last.id).toBe(workOf(first).id);
      expect(must(last.durationMs)).toBeGreaterThanOrEqual(100);
    } finally {
      agent.close();
    }
  });

  it("a chat with the user while the sub-agent works belongs to the same piece of work", async () => {
    const gate = deferred();
    const { agent, wakes } = makeAgent({ workerGate: () => gate.promise });
    try {
      const ack = await agent.run("research the market");
      const chat = await agent.run("how are you?");
      expect(workOf(chat).id).toBe(workOf(ack).id);
      expect(workOf(chat).runs).toBe(2);
      expect(workOf(chat).endedAt).toBeUndefined(); // the sub-agent still works
      gate.resolve();
      await agent.waitForIdle();
      const work = workOf(await must(wakes[0]));
      expect(work.runs).toBe(3);
      expect(work.endedAt).toBeDefined();
    } finally {
      agent.close();
    }
  });

  it("a prompt waiting in the queue keeps the work going until it has been answered", async () => {
    const { agent } = makeAgent({ slowMs: 40 });
    try {
      const first = agent.run("one");
      const second = agent.queue("two");
      const [a, b] = await Promise.all([first, second]);
      expect(workOf(a).endedAt).toBeUndefined();
      expect(workOf(b).id).toBe(workOf(a).id);
      expect(workOf(b).runs).toBe(2);
      expect(workOf(b).endedAt).toBeDefined();
    } finally {
      agent.close();
    }
  });

  it("a steer the run had no turn left for is a follow-up run of the same work", async () => {
    const { agent } = makeAgent({ slowMs: 100 }, { maxTurns: 1 });
    try {
      const first = agent.run("one");
      await sleep(30);
      const second = agent.steer("two"); // arrives mid-run; with one turn allowed the run ends before it can be read
      const [a, b] = await Promise.all([first, second]);
      expect(b.text).toBe("answer to: two");
      expect(workOf(a).endedAt).toBeUndefined();
      expect(workOf(b).id).toBe(workOf(a).id);
      expect(workOf(b).runs).toBe(2);
      expect(workOf(b).endedAt).toBeDefined();
    } finally {
      agent.close();
    }
  });

  it("an aborted run ends the work when nothing runs in the background", async () => {
    const { agent } = makeAgent({ hang: "hang" });
    try {
      const run = agent.run("hang forever").catch((e: unknown) => e as { partial?: { timing?: { work?: WorkTimingTrace } } });
      await sleep(50);
      agent.interrupt(new Error("stop it"));
      const err = (await run) as { partial?: { timing?: { work?: WorkTimingTrace } } };
      const work = must(err.partial?.timing?.work);
      expect(work.endedAt).toBeDefined();
      expect(work.runs).toBe(1);
    } finally {
      agent.close();
    }
  });

  it("an aborted run does not end the work while a sub-agent still works", async () => {
    const gate = deferred();
    const { agent, wakes } = makeAgent({ workerGate: () => gate.promise, hang: "hang" });
    try {
      const ack = await agent.run("research the market");
      const run = agent.run("hang forever").catch((e: unknown) => e);
      await sleep(50);
      agent.interrupt(new Error("stop it"));
      const err = (await run) as { partial?: { timing?: { work?: WorkTimingTrace } } };
      const open = must(err.partial?.timing?.work);
      expect(open.endedAt).toBeUndefined();
      expect(open.id).toBe(workOf(ack).id);
      gate.resolve();
      await agent.waitForIdle();
      expect(workOf(await must(wakes[0])).runs).toBe(3);
    } finally {
      agent.close();
    }
  });

  it("a run that is tried again is counted once, and its response keeps its timing", async () => {
    RUN_RETRY_DELAYS_MS.splice(0, RUN_RETRY_DELAYS_MS.length, 1, 1, 1, 1);
    const { agent } = makeAgent({ failFirst: 503 }, { runRetries: 2, retry: { maxRetries: 0 } });
    try {
      const res = await agent.run("hello");
      expect(res.text).toBe("answer to: hello");
      expect(workOf(res).runs).toBe(1);
      expect(workOf(res).endedAt).toBeDefined();
    } finally {
      agent.close();
    }
  });

  it("work whose sub-agent was cancelled is over at once, and the next prompt starts new work", async () => {
    const gate = deferred();
    const { agent, wakes } = makeAgent({ workerGate: () => gate.promise });
    try {
      const ack = await agent.run("research the market");
      expect(workOf(ack).endedAt).toBeUndefined();
      await sleep(120); // the sub-agent works for a while
      const [worker] = agent.workers.list();
      const cancelledAt = Date.now();
      await agent.workers.cancel(must(worker).id);
      // Nothing is left to answer, and no run will come: the work ended when the sub-agent was cancelled.
      const old = must(agent.timings()[0]?.work);
      expect(old.endedAt).toBeDefined();
      expect(must(old.endedAt)).toBeGreaterThanOrEqual(cancelledAt);
      expect(must(old.durationMs)).toBeGreaterThanOrEqual(120);
      expect(must(old.waitingMs)).toBeGreaterThanOrEqual(100);
      expect(old.runs).toBe(1);
      // ...and the end is saved, not only in memory.
      await sleep(10);
      const dir = sessionDirFor(must(agent.persistConfig?.dir), agent.sessionId);
      expect(must(loadSessionDir(dir)?.session.runs?.[0]?.timing?.work).endedAt).toBeDefined();

      await sleep(50);
      const next = await agent.run("something else");
      expect(workOf(next).id).not.toBe(workOf(ack).id);
      expect(workOf(next).runs).toBe(1);
      expect(workOf(next).endedAt).toBeDefined();
      expect(workOf(next).startedAt).toBeGreaterThan(must(old.endedAt)); // not stretched over the gap
      expect(wakes).toHaveLength(0);
      gate.resolve();
    } finally {
      agent.close();
    }
  });

  it("a sub-agent started from code without `wake` does not hold the work open", async () => {
    const gate = deferred();
    const { agent } = makeAgent({ workerGate: () => gate.promise });
    try {
      await agent.workers.spawn({ name: "quiet", instructions: "Analyze.", task: "task A" });
      const res = await agent.run("hello");
      expect(workOf(res).endedAt).toBeDefined();
      gate.resolve();
      await agent.waitForSubagents();
    } finally {
      agent.close();
    }
  });

  it("a named session has no run mark and no work", async () => {
    const { agent } = makeAgent({});
    try {
      const res = await agent.run("hello", { sessionId: "side-chat" });
      expect(must(res.timing).work).toBeUndefined();
    } finally {
      agent.close();
    }
  });

  it("a streamed run carries the work on its result, like a run", async () => {
    const { agent } = makeAgent({});
    try {
      const stream = agent.stream("hello");
      for await (const ev of stream) void ev; // drain the events
      const res = await stream.result();
      expect(workOf(res).id).toBe(must(agent.timings()[0]).runId!);
      expect(workOf(res).endedAt).toBeDefined();
      expect(workOf(res).runs).toBe(1);
    } finally {
      agent.close();
    }
  });

  it("a sub-agent that finishes while the user is chatting is answered in that run, which ends the work", async () => {
    const gate = deferred();
    const { agent, wakes } = makeAgent({ workerGate: () => gate.promise, slowMs: 150 });
    try {
      const ack = await agent.run("research the market");
      const chat = agent.run("how are you?");
      await sleep(40);
      gate.resolve(); // the sub-agent finishes while the chat run is still busy: its result is handed to that run
      const res = await chat;
      expect(wakes).toHaveLength(0); // no wake turn was needed
      expect(res.text).toBe("Summary of the findings.");
      const work = workOf(res);
      expect(work.id).toBe(workOf(ack).id);
      expect(work.runs).toBe(2);
      expect(work.endedAt).toBeDefined();
    } finally {
      agent.close();
    }
  });

  it("a run that fails ends the work, with the figure on the error's partial", async () => {
    const { agent } = makeAgent({ failFirst: 400 });
    try {
      const err = (await agent.run("hello").catch((e: unknown) => e)) as { partial?: { timing?: { work?: WorkTimingTrace } } };
      const work = must(err.partial?.timing?.work);
      expect(work.endedAt).toBeDefined();
      expect(work.runs).toBe(1);
    } finally {
      agent.close();
    }
  });

  it("a streamed run that fails or is aborted carries the figure on its error too", async () => {
    const failing = makeAgent({ failFirst: 400 });
    try {
      const err = (await failing.agent.stream("hello").result().catch((e: unknown) => e)) as { partial?: { timing?: { work?: WorkTimingTrace } } };
      expect(must(err.partial?.timing?.work).endedAt).toBeDefined();
    } finally {
      failing.agent.close();
    }
    const hanging = makeAgent({ hang: "hang" });
    try {
      const controller = new AbortController();
      const result = hanging.agent.stream("hang forever", { signal: controller.signal }).result().catch((e: unknown) => e);
      await sleep(50);
      controller.abort(new Error("stop it"));
      const err = (await result) as { partial?: { timing?: { work?: WorkTimingTrace } } };
      expect(must(err.partial?.timing?.work).endedAt).toBeDefined();
    } finally {
      hanging.agent.close();
    }
  });

  it("a streamed answer that is not valid structured output fails the run and ends the work", async () => {
    const { agent } = makeAgent({}, { output: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } });
    try {
      const err = (await agent.stream("hello").result().catch((e: unknown) => e)) as { partial?: { timing?: { work?: WorkTimingTrace } } };
      const work = must(err.partial?.timing?.work);
      expect(work.endedAt).toBeDefined();
      expect(work.runs).toBe(1);
    } finally {
      agent.close();
    }
  });

  it("a delivery that waits for its wake turn counts as work still going on", async () => {
    const host: BackgroundWakeHost = {
      sessionId: "s",
      isClosed: false,
      takesResults: true,
      prompts: DEFAULT_PROMPTS,
      activeRunSession: undefined,
      backgroundStore: () => undefined,
      injectBusyCompletion: () => false,
      saveNow: () => true,
      startWakeTurn: () => ({ result: () => Promise.resolve({}) }) as never,
    };
    const controller = new BackgroundWakeController(host);
    expect(controller.hasQueuedDelivery()).toBe(false);
    controller.deliverItems([
      { taskId: "t1", workerId: "w1", workerName: "w", kind: "dynamic", status: "completed", message: "m", metadata: {} as never, sessionId: "s" },
    ]);
    expect(controller.hasQueuedDelivery()).toBe(true); // queued for the next microtask
    await sleep(5);
    expect(controller.hasQueuedDelivery()).toBe(false); // the wake turn has started: that run is the one that answers
  });

  it("the saved session holds the work of the run that ended it", async () => {
    const gate = deferred();
    const { agent } = makeAgent({ workerGate: () => gate.promise });
    const dir = must(agent.persistConfig?.dir);
    try {
      await agent.run("research the market");
      gate.resolve();
      await agent.waitForIdle();
      const loaded = must(loadSessionDir(sessionDirFor(dir, agent.sessionId)) ?? undefined);
      const last = must(loaded.session.runs?.[1]);
      expect(must(last.timing?.work).endedAt).toBeDefined();
      expect(must(last.timing?.work).runs).toBe(2);
      // The acknowledgement run ended while the work was open; the final figure was written for it afterwards.
      expect(loaded.session.runs?.[0]?.timing?.work).toEqual(last.timing?.work);
      // The work starts when the first prompt arrived (the run mark), not when the loop got going.
      expect(must(last.timing?.work).startedAt).toBe(must(loaded.session.runs?.[0]).at);
    } finally {
      agent.close();
    }
  });
});

describe("work that no run is left to end", () => {
  it("closing the agent ends the work it still held open", async () => {
    const gate = deferred();
    const { agent } = makeAgent({ workerGate: () => gate.promise });
    await agent.run("research the market");
    expect(must(agent.timings()[0]?.work).endedAt).toBeUndefined();
    await sleep(60);
    agent.close();
    const work = must(agent.timings()[0]?.work);
    expect(work.endedAt).toBeDefined();
    expect(must(work.durationMs)).toBeGreaterThanOrEqual(60);
    // The end was saved before the agent let go of its folder.
    const dir = sessionDirFor(must(agent.persistConfig?.dir), agent.sessionId);
    expect(must(loadSessionDir(dir)?.session.runs?.[0]?.timing?.work)).toEqual(work);
    gate.resolve();
  });

  it("a sub-agent cancelled while the user is chatting: the chat run ends the work, and every run shows the same figure", async () => {
    const gate = deferred();
    const { agent } = makeAgent({ workerGate: () => gate.promise, slowMs: 150 });
    try {
      const ack = await agent.run("research the market");
      const chat = agent.run("how are you?");
      await sleep(40);
      const [worker] = agent.workers.list();
      await agent.workers.cancel(must(worker).id); // while the chat run is busy
      expect(must(agent.timings()[0]?.work).endedAt).toBeUndefined(); // that run decides, not the cancel
      const res = await chat;
      const work = workOf(res);
      expect(work.id).toBe(workOf(ack).id);
      expect(work.runs).toBe(2);
      expect(work.endedAt).toBeDefined();
      expect(agent.timings().map((t) => t.work)).toEqual([work, work]);
      gate.resolve();
    } finally {
      agent.close();
    }
  });

  it("a waiting prompt that is dropped before it runs ends the work it held open", async () => {
    const { agent } = makeAgent({ slowMs: 40 });
    try {
      const first = agent.run("one");
      const second = agent.queue("two").catch((e: unknown) => e);
      const firstRes = await first;
      expect(workOf(firstRes).endedAt).toBeUndefined(); // "two" is waiting
      agent.clearQueue(); // runs before the queue pump: "two" never starts
      expect(((await second) as Error).message).toContain("Queue cleared");
      await sleep(20);
      const work = must(agent.timings()[0]?.work);
      expect(work.endedAt).toBeDefined();
      expect(work.runs).toBe(1);
      // The end was written to the journal, though no run was there to save it.
      const dir = sessionDirFor(must(agent.persistConfig?.dir), agent.sessionId);
      expect(must(loadSessionDir(dir)?.session.runs?.[0]?.timing?.work)).toEqual(work);
    } finally {
      agent.close();
    }
  });

  it("a waiting prompt that fails before its run begins ends the work too", async () => {
    const { agent } = makeAgent({ slowMs: 40 });
    try {
      const first = agent.run("one");
      const second = agent.queue("two", { thinking: "nonsense" as never }).catch((e: unknown) => e);
      await first;
      expect(await second).toBeInstanceOf(Error); // refused before it started: no run, no timing
      await sleep(20);
      const work = must(agent.timings()[0]?.work);
      expect(work.endedAt).toBeDefined();
    } finally {
      agent.close();
    }
  });

  it("a wake turn that cannot start ends the work its delivery held open", async () => {
    const gate = deferred();
    const { agent, wakes } = makeAgent({ workerGate: () => gate.promise });
    try {
      await agent.run("research the market");
      (agent as unknown as { modelStringOrSpec: string }).modelStringOrSpec = ""; // the wake turn will fail to resolve its model
      gate.resolve();
      for (let i = 0; i < 100 && agent.workers.awaitingWake() > 0; i++) await sleep(10);
      await sleep(30);
      expect(wakes).toHaveLength(0);
      const work = must(agent.timings()[0]?.work);
      expect(work.endedAt).toBeDefined();
    } finally {
      agent.close();
    }
  });

  it("work left open by something that no longer exists ends where it last was when the next prompt comes", async () => {
    const { agent } = makeAgent({});
    try {
      // The only way to be here without the cases above is work restored from disk after a restart: make one by hand.
      const first = await agent.run("hello");
      const mark = must(agent.runMarks[0]);
      const stale: WorkTimingTrace = { id: mark.id, startedAt: workOf(first).startedAt, activeMs: 5_000, runs: 1 };
      mark.timing = { ...must(mark.timing), work: stale };
      const internals = agent as unknown as { workSpan?: WorkTimingTrace; workLastAt?: number };
      internals.workSpan = stale;
      internals.workLastAt = stale.startedAt + 8_000;

      const res = await agent.run("again");
      expect(workOf(res).id).not.toBe(stale.id); // it did not join the stale work
      expect(workOf(res).runs).toBe(1);
      const old = must(agent.timings()[0]?.work);
      expect(old.endedAt).toBe(stale.startedAt + 8_000); // ended where the work last was, not now
      expect(old.durationMs).toBe(8_000);
      expect(old.waitingMs).toBe(3_000);
    } finally {
      agent.close();
    }
  });
});
