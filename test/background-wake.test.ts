import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  Agent,
  type AgentResponse,
  type StreamEvent,
  telemetryBus,
} from "../src/index.ts";
import type { BackgroundWakeInfo } from "../src/types/agent.ts";
import { buildDynamicWorkerConfig, buildSubAgentConfig } from "../src/agent/worker.ts";
import { clearInteractionChains } from "../src/providers/google.ts";
import { clearSessionRouting } from "../src/providers.ts";
import { BackgroundTaskStore } from "../src/session/background.ts";
import { sseFrame } from "./helpers.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "aa-bg-wake-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  clearInteractionChains();
  clearSessionRouting();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

function toolReply(body: Record<string, unknown>, calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): Response {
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

function lastUserText(body: Record<string, unknown>): string {
  const msgs = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
  return String([...msgs].reverse().find((m) => m.role === "user")?.content ?? "");
}

describe("automatic idle wake-up & busy completion delivery", () => {
  it("automatically wakes an idle agent on worker settlement, fires onWake/telemetry, updates store, and avoids double-counting usage", async () => {
    const dir = makeTempDir();
    const workerGate = deferred();
    const wakeGate = deferred();

    const fetchMock = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const prompt = lastUserText(body);
      const hasTool = ((body.messages ?? []) as Array<{ role: string }>).some((m) => m.role === "tool");

      if (body.model === "worker-m") {
        await workerGate.promise;
        return reply(body, "worker findings: 42");
      }

      if (prompt.includes("[worker ") && prompt.includes("worker findings: 42")) {
        return reply(body, "Wake summary: 42");
      }
      if (!hasTool) {
        return toolReply(body, [
          { id: "call_spawn", name: "subagents", args: { command: "spawn", name: "analyst", instructions: "Analyze.", task: "compute answer" } },
        ]);
      }
      return reply(body, "Started analyst in the background.");
    }) as unknown as typeof fetch;

    const configWakes: Array<{ info: BackgroundWakeInfo; events: string[]; result: Promise<AgentResponse> }> = [];
    const listenerWakes: BackgroundWakeInfo[] = [];
    const telemetryEvents: Array<{ code: string; data?: Record<string, unknown> }> = [];
    const unsubTelemetry = telemetryBus.onEvent((e) => {
      if (e.code === "agent.background_wake") {
        telemetryEvents.push({ code: e.code, data: e.data as Record<string, unknown> | undefined });
      }
    });

    const agent = new Agent({
      model: "compat/main-m",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
      persist: { dir },
      dynamicSubagents: { model: "compat/worker-m" },
      onWake: (stream, info) => {
        const events: string[] = [];
        void (async () => {
          for await (const ev of stream as AsyncIterable<StreamEvent>) {
            events.push(ev.type);
          }
          wakeGate.resolve();
        })();
        configWakes.push({ info, events, result: stream.result() });
      },
    });

    const unsubListener = agent.onWake((_stream, info) => {
      listenerWakes.push(info);
    });

    try {
      const first = await agent.run("start research");
      expect(first.text).toBe("Started analyst in the background.");

      // Agent is idle while worker is still gated.
      const store = BackgroundTaskStore.forSession(dir, agent.sessionId);
      expect(store.listActive()).toHaveLength(1);
      expect(configWakes).toHaveLength(0);

      // Release worker and wait for the automatic idle wake turn to finish.
      workerGate.resolve();
      await wakeGate.promise;
      await agent.waitForIdle();

      expect(configWakes).toHaveLength(1);
      expect(listenerWakes).toHaveLength(1);

      const wake = configWakes[0]!;
      expect(wake.info.kind).toBe("dynamic");
      expect(wake.info.status).toBe("completed");
      expect(wake.info.workerName).toBe("analyst");
      expect(wake.info.taskIds).toEqual([wake.info.taskId]);
      expect(wake.events).toContain("start");
      expect(wake.events).toContain("text_delta");
      expect(wake.events).toContain("done");

      const wakeRes = await wake.result;
      expect(wakeRes.text).toBe("Wake summary: 42");
      expect(wakeRes.subagents).toHaveLength(1);
      expect(wakeRes.subagents?.[0]?.name).toBe("analyst");

      // Persistent background task record is now marked "delivered".
      expect(store.listUndelivered()).toHaveLength(0);
      const record = store.get(wake.info.taskId);
      expect(record?.status).toBe("delivered");
      expect(record?.deliveredAt).toBeDefined();

      // Telemetry emitted once with matching task info.
      expect(telemetryEvents).toHaveLength(1);
      expect(telemetryEvents[0]?.data?.workerId).toBe(wake.info.workerId);
      expect(telemetryEvents[0]?.data?.taskId).toBe(wake.info.taskId);

      // Usage total: Turn 1 main (14 tokens across 2 calls) + Worker (7 tokens) + Wake (7 tokens) = 28 (no double count).
      expect(agent.usageReport().total.tokens.total).toBe(28);

      unsubListener();
    } finally {
      unsubTelemetry();
      agent.close();
    }
  });

  it("injects into active steerInbox instead of firing onWake when Main Agent is busy mid-turn", async () => {
    const dir = makeTempDir();
    const workerGate = deferred();
    const busyTurnEntered = deferred();
    const busyTurnRelease = deferred();

    const fetchMock = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const msgs = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
      const prompt = lastUserText(body);

      if (body.model === "worker-m") {
        await workerGate.promise;
        return reply(body, "busy-time discovery");
      }

      if (msgs.some((m) => m.role === "user" && String(m.content).includes("busy-time discovery"))) {
        return reply(body, "Incorporated discovery mid-turn.");
      }

      if (prompt.includes("still busy check")) {
        busyTurnEntered.resolve();
        await busyTurnRelease.promise;
        // Request a cheap local step so the turn loops once and drains steerInbox.
        return toolReply(body, [{ id: "call_ping", name: "subagents", args: { command: "list" } }]);
      }

      if (msgs.some((m) => m.role === "tool")) {
        return reply(body, "Worker started.");
      }

      return toolReply(body, [
        { id: "call_spawn", name: "subagents", args: { command: "spawn", name: "scout", instructions: "Scout.", task: "check area" } },
      ]);
    }) as unknown as typeof fetch;

    const wakes: BackgroundWakeInfo[] = [];
    const agent = new Agent({
      model: "compat/main-m",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
      persist: { dir },
      dynamicSubagents: { model: "compat/worker-m" },
      onWake: (_stream, info) => wakes.push(info),
    });

    try {
      await agent.run("kick off");

      // Start Turn 2 and hold Main Agent mid-turn before letting the worker finish.
      const turn2Promise = agent.run("still busy check");
      await busyTurnEntered.promise;

      workerGate.resolve();
      await agent.workers.waitAll();
      busyTurnRelease.resolve();

      const turn2Res = await turn2Promise;
      await agent.waitForIdle();

      expect(turn2Res.text).toBe("Incorporated discovery mid-turn.");
      expect(wakes).toHaveLength(0);

      const store = BackgroundTaskStore.forSession(dir, agent.sessionId);
      const tasks = store.list();
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.status).toBe("delivered");
    } finally {
      agent.close();
    }
  });

  it("coalesces simultaneous idle completions into one wake turn and injects later arrivals into an active wake turn", async () => {
    const dir = makeTempDir();
    const batch1Gate = deferred();
    const wakeActiveGate = deferred();
    const wakeReleaseGate = deferred();
    const lateWorkerGate = deferred();
    let wakeTurnCalls = 0;

    const fetchMock = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const msgs = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
      const prompt = lastUserText(body);

      if (body.model === "worker-m") {
        if (prompt.includes("task C")) {
          await lateWorkerGate.promise;
          return reply(body, "result C");
        }
        await batch1Gate.promise;
        return reply(body, prompt.includes("task A") ? "result A" : "result B");
      }

      if (msgs.some((m) => m.role === "user" && String(m.content).includes("result C"))) {
        return reply(body, "All A, B, and C summarized in one wake run.");
      }

      if (prompt.includes("[worker ") && (prompt.includes("result A") || prompt.includes("result B"))) {
        wakeTurnCalls++;
        if (wakeTurnCalls === 1) {
          wakeActiveGate.resolve();
          await wakeReleaseGate.promise;
          return toolReply(body, [{ id: "call_list", name: "subagents", args: { command: "list" } }]);
        }
        return reply(body, "A and B done.");
      }

      if (msgs.some((m) => m.role === "tool")) {
        return reply(body, "Launched A, B, C.");
      }

      return toolReply(body, [
        { id: "c1", name: "subagents", args: { command: "spawn", name: "w1", instructions: "Work.", task: "task A" } },
        { id: "c2", name: "subagents", args: { command: "spawn", name: "w2", instructions: "Work.", task: "task B" } },
        { id: "c3", name: "subagents", args: { command: "spawn", name: "w3", instructions: "Work.", task: "task C" } },
      ]);
    }) as unknown as typeof fetch;

    const wakeInfos: BackgroundWakeInfo[] = [];
    const wakeDone = deferred();

    const agent = new Agent({
      model: "compat/main-m",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
      persist: { dir },
      dynamicSubagents: { model: "compat/worker-m" },
      onWake: (stream, info) => {
        wakeInfos.push(info);
        void stream.result().then(() => wakeDone.resolve());
      },
    });

    try {
      await agent.run("launch three");

      // Release w1 and w2 together -> both finish before microtask flush and coalesce into ONE wake turn.
      batch1Gate.resolve();
      await wakeActiveGate.promise;

      expect(wakeInfos).toHaveLength(1);
      expect(wakeInfos[0]!.taskIds).toHaveLength(2);

      // Now while that single wake turn is active, release w3 -> injected via steerInbox into the active wake turn!
      lateWorkerGate.resolve();
      await agent.workers.waitAll();
      wakeReleaseGate.resolve();

      await wakeDone.promise;
      await agent.waitForIdle();

      expect(wakeInfos).toHaveLength(1);
      const store = BackgroundTaskStore.forSession(dir, agent.sessionId);
      expect(store.listUndelivered()).toHaveLength(0);
      expect(store.list().every((t) => t.status === "delivered")).toBe(true);
    } finally {
      agent.close();
    }
  });

  it("cancels pending wakes cleanly on agent.close()", async () => {
    const gate = deferred();
    let mainRequests = 0;

    const fetchMock = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.model === "worker-m") {
        await gate.promise;
        return reply(body, "done");
      }
      mainRequests++;
      const hasTool = ((body.messages ?? []) as Array<{ role: string }>).some((m) => m.role === "tool");
      if (!hasTool) {
        return toolReply(body, [
          { id: "c1", name: "subagents", args: { command: "spawn", name: "w", instructions: "Work.", task: "work" } },
        ]);
      }
      return reply(body, "running");
    }) as unknown as typeof fetch;

    const wakes: BackgroundWakeInfo[] = [];
    const agent = new Agent({
      model: "compat/main-m",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
      dynamicSubagents: { model: "compat/worker-m" },
      onWake: (_s, info) => wakes.push(info),
    });

    await agent.run("start");
    expect(mainRequests).toBe(2);

    // Close before worker settles; resolving gate afterward must not start a wake turn.
    agent.close();
    gate.resolve();
    await Promise.resolve();
    await agent.waitForIdle();

    expect(wakes).toHaveLength(0);
    expect(mainRequests).toBe(2);
  });
});

describe("prompt-cache preservation across continuous turns and wakes", () => {
  it("preserves identical system prompt, tools, and append-only messages prefix on Chat Completions", async () => {
    const dir = makeTempDir();
    const workerGate = deferred();
    const mainBodies: Array<Record<string, unknown>> = [];
    const wakeDone = deferred();

    const fetchMock = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.model === "worker-m") {
        await workerGate.promise;
        return reply(body, "cached-worker-result");
      }
      mainBodies.push(structuredClone(body));
      const msgs = (body.messages ?? []) as Array<{ role: string }>;
      const userCount = msgs.filter((m) => m.role === "user").length;
      const last = msgs[msgs.length - 1];
      if (userCount === 1 && last?.role === "user") {
        return toolReply(body, [
          { id: "call_1", name: "subagents", args: { command: "spawn", name: "cached-w", instructions: "Help.", task: "analyze" } },
        ]);
      }
      if (userCount === 1 && last?.role === "tool") return reply(body, "Spawned cached-w.");
      if (userCount === 2) return reply(body, "Sure, chatting while it works.");
      return reply(body, "Observed wake completion.");
    }) as unknown as typeof fetch;

    const agent = new Agent({
      model: "compat/main-m",
      instructions: "Stable root instructions for prompt caching.",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
      persist: { dir },
      dynamicSubagents: { model: "compat/worker-m" },
      onWake: (stream) => {
        void stream.result().then(() => wakeDone.resolve(), (e) => wakeDone.reject(e));
      },
    });

    try {
      await agent.run("begin");
      await agent.run("unrelated side chat");
      workerGate.resolve();
      await wakeDone.promise;
      await agent.waitForIdle();

      expect(mainBodies.length).toBe(4);
      // Every request shares exact system message and exact serialized tools list.
      const baseTools = JSON.stringify(mainBodies[0]!.tools);
      const baseSystem = JSON.stringify((mainBodies[0]!.messages as unknown[])[0]);
      for (const req of mainBodies) {
        expect(JSON.stringify(req.tools)).toBe(baseTools);
        expect(JSON.stringify((req.messages as unknown[])[0])).toBe(baseSystem);
      }

      // Earlier messages prefix is strictly append-only byte-for-byte across all 4 requests.
      for (let i = 1; i < mainBodies.length; i++) {
        const prev = mainBodies[i - 1]!.messages as unknown[];
        const curr = mainBodies[i]!.messages as unknown[];
        expect(curr.length).toBeGreaterThan(prev.length);
        expect(curr.slice(0, prev.length)).toEqual(prev);
      }
    } finally {
      agent.close();
    }
  });

  it("keeps Google Interactions previous_interaction_id chain unbroken across user follow-ups and wakes", async () => {
    const dir = makeTempDir();
    const workerGate = deferred();
    const wakeDone = deferred();
    const mainBodies: Array<Record<string, unknown>> = [];
    let mainSeq = 0;

    const interactionText = (id: string, text: string) =>
      new Response(
        JSON.stringify({
          id,
          object: "interaction",
          status: "completed",
          steps: [{ type: "model_output", content: [{ type: "text", text }] }],
          usage: { total_tokens: 3, total_input_tokens: 1, total_output_tokens: 2 },
        }),
        { status: 200 }
      );

    const interactionCall = (id: string) =>
      new Response(
        JSON.stringify({
          id,
          object: "interaction",
          status: "requires_action",
          steps: [
            {
              type: "function_call",
              id: "fc_1",
              name: "subagents",
              arguments: { command: "spawn", name: "gworker", instructions: "Analyze.", task: "check" },
            },
          ],
          usage: { total_tokens: 3, total_input_tokens: 1, total_output_tokens: 2 },
        }),
        { status: 200 }
      );

    const workerSse = (id: string, text: string) =>
      new Response(
        [
          { event_type: "interaction.created", interaction: { id } },
          { event_type: "step.delta", index: 0, delta: { type: "text", text } },
          {
            event_type: "interaction.completed",
            interaction: { id, status: "completed", usage: { total_tokens: 3, total_input_tokens: 1, total_output_tokens: 2 } },
          },
        ]
          .map((e) => `data: ${JSON.stringify(e)}\n\n`)
          .join(""),
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );

    const fetchMock = (async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (String(body.system_instruction ?? "").includes("Analyze.")) {
        await workerGate.promise;
        return url.includes("alt=sse") || body.stream
          ? workerSse("v1_worker_1", "google worker result")
          : interactionText("v1_worker_1", "google worker result");
      }
      if (url.includes("alt=sse") || body.stream) {
        mainBodies.push(structuredClone(body));
        mainSeq++;
        return workerSse(`v1_main_${mainSeq}`, "Wake reply with gworker result.");
      }
      mainBodies.push(structuredClone(body));
      mainSeq++;
      if (mainSeq === 1) return interactionCall("v1_main_1");
      if (mainSeq === 2) return interactionText("v1_main_2", "Launched gworker.");
      return interactionText("v1_main_3", "Side chat reply.");
    }) as unknown as typeof fetch;

    const agent = new Agent({
      model: "google/gemini-3.5-flash-lite",
      apiKey: "k",
      fetch: fetchMock,
      persist: { dir },
      dynamicSubagents: { model: "google/gemini-3.5-flash-lite" },
      onWake: (stream) => {
        void stream.result().then(() => wakeDone.resolve(), (e) => wakeDone.reject(e));
      },
    });

    try {
      await agent.run("start");
      await agent.run("side question");
      workerGate.resolve();
      await wakeDone.promise;
      await agent.waitForIdle();

      expect(mainBodies.map((b) => b.previous_interaction_id)).toEqual([undefined, "v1_main_1", "v1_main_2", "v1_main_3"]);
    } finally {
      agent.close();
    }
  });

  it("propagates cache=\"implicit\" to all workers and explicit TTLs only when providers match", () => {
    const implicitParent = new Agent({
      model: "openai/gpt-5.4",
      apiKey: "k",
      cache: "implicit",
      dynamicSubagents: { model: "anthropic/claude-opus-4.6" },
    });
    const implicitWorker = buildDynamicWorkerConfig(implicitParent, {
      name: "w",
      instructions: "Work.",
      sessionId: "s-1",
      tools: {},
    });
    expect(implicitWorker.cache).toBe("implicit");

    const explicitParent = new Agent({
      model: "anthropic/claude-opus-4.6",
      apiKey: "k",
      cache: "1h",
      dynamicSubagents: { model: "anthropic/claude-opus-4.6" },
    });
    const sameProviderDyn = buildDynamicWorkerConfig(explicitParent, {
      name: "same",
      instructions: "Work.",
      sessionId: "s-2",
      tools: {},
    });
    expect(sameProviderDyn.cache).toBe("1h");

    const crossProviderSpec = buildSubAgentConfig(
      explicitParent,
      {
        name: "cross",
        description: "Cross-provider worker",
        instructions: "Work.",
        model: "openai/gpt-5.4",
      },
      0
    );
    expect(crossProviderSpec.cache).toBeUndefined();

    const sameProviderSpec = buildSubAgentConfig(
      explicitParent,
      {
        name: "local",
        description: "Same-provider worker",
        instructions: "Work.",
      },
      1
    );
    expect(sameProviderSpec.cache).toBe("1h");

    implicitParent.close();
    explicitParent.close();
  });
});
