import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { Agent, tool } from "../src/index.ts";
import { BackgroundTaskStore } from "../src/session/background.ts";
import { sseFrame } from "./helpers.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "aa-sub-timing-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 };

function streamReply(parts: Array<{ reasoning?: string; content?: string; toolCall?: { id: string; name: string; args: Record<string, unknown> } }>, delayMs = 8): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      for (const part of parts) {
        await new Promise((r) => setTimeout(r, delayMs));
        if (part.reasoning) {
          controller.enqueue(encoder.encode(sseFrame({ id: "r", choices: [{ delta: { reasoning_content: part.reasoning } }] })));
        }
        if (part.content) {
          controller.enqueue(encoder.encode(sseFrame({ id: "r", choices: [{ delta: { content: part.content } }] })));
        }
        if (part.toolCall) {
          controller.enqueue(
            encoder.encode(
              sseFrame({
                id: "r",
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: part.toolCall.id,
                          type: "function",
                          function: { name: part.toolCall.name, arguments: JSON.stringify(part.toolCall.args) },
                        },
                      ],
                    },
                  },
                ],
              })
            )
          );
        }
      }
      const hasTool = parts.some((p) => p.toolCall);
      controller.enqueue(
        encoder.encode(sseFrame({ id: "r", choices: [{ delta: {}, finish_reason: hasTool ? "tool_calls" : "stop" }], usage }))
      );
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function jsonText(text: string): Response {
  return new Response(
    JSON.stringify({ id: "r", choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], usage }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function jsonCalls(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): Response {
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

describe("sub-agent timing roll-up into parent and background records", () => {
  it("links backgroundTaskId on launch/steer tools and rolls settled worker timing into parent runMarks and session disk", async () => {
    const dir = makeTempDir();
    const workerGate = deferred();
    let workerId = "";
    let workerTurn = 0;

    const ping = tool({
      description: "slow lookup",
      input: z.object({ q: z.string() }),
      execute: async () => {
        await new Promise((r) => setTimeout(r, 10));
        return "lookup-ok";
      },
    });

    const fetchMock = (async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const msgs = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
      if (body.model === "worker-m") {
        workerTurn++;
        if (workerTurn === 1) {
          return streamReply([{ reasoning: "thinking step", toolCall: { id: "wt1", name: "ping", args: { q: "x" } } }], 8);
        }
        await workerGate.promise;
        return streamReply([{ reasoning: "more thought", content: "deep worker answer" }], 8);
      }

      const lastUser = String([...msgs].reverse().find((m) => m.role === "user")?.content ?? "");
      const lastMsg = msgs[msgs.length - 1];
      if (lastUser === "start") {
        if (lastMsg?.role === "tool") return jsonText("Spawned analyst in background.");
        return jsonCalls([
          { id: "c_spawn", name: "subagents", args: { command: "spawn", name: "analyst", instructions: "Analyze.", task: "work", tools: ["ping"] } },
        ]);
      }
      if (lastUser === "steer it") {
        if (lastMsg?.role === "tool") return jsonText("Steered analyst.");
        return jsonCalls([{ id: "c_steer", name: "subagents", args: { command: "steer", id: workerId, task: "focus on Y" } }]);
      }
      return jsonText("Wake summary.");
    }) as unknown as typeof fetch;

    const agent = new Agent({
      model: "compat/main-m",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "timing-tree",
      persist: { dir },
      fetch: fetchMock,
      dynamicSubagents: { model: "compat/worker-m", tools: { ping } },
    });

    try {
      const launchRes = await agent.run("start");
      const list = agent.workers.list();
      expect(list).toHaveLength(1);
      workerId = list[0]!.id;
      const taskId = list[0]!.activeTaskId!;
      expect(taskId).toBeTruthy();

      // Launch turn recorded `background_started` + `backgroundTaskId` + running SubagentTimingRef.
      const launchToolTiming = launchRes.timing?.turns[0]?.tools[0];
      expect(launchToolTiming?.status).toBe("background_started");
      expect(launchToolTiming?.backgroundTaskId).toBe(taskId);

      const initialSubRef = launchRes.timing?.turns[0]?.subagents[0];
      expect(initialSubRef?.workerId).toBe(workerId);
      expect(initialSubRef?.taskId).toBe(taskId);
      expect(initialSubRef?.name).toBe("analyst");
      expect(initialSubRef?.status).toBe("running");

      // Steer mid-run links `backgroundTaskId` without creating a second subagent timing entry.
      const steerRes = await agent.run("steer it");
      const steerToolTiming = steerRes.timing?.turns[0]?.tools[0];
      expect(steerToolTiming?.status).toBe("succeeded");
      expect(steerToolTiming?.backgroundTaskId).toBe(taskId);
      expect(steerRes.timing?.turns[0]?.subagents).toHaveLength(0);

      // Let worker settle and wake finish.
      workerGate.resolve();
      await agent.waitForIdle();

      const parentTimingAfter = agent.timings()[0]!;
      const settledRef = parentTimingAfter.turns[0]?.subagents[0];
      expect(settledRef?.status).toBe("completed");
      expect(settledRef?.taskId).toBe(taskId);
      expect(settledRef?.endedAt).toBeDefined();
      expect(settledRef?.durationMs).toBeGreaterThan(0);
      expect(settledRef?.thinkingMs).toBeGreaterThan(0);
      expect(settledRef?.outputMs).toBeGreaterThan(0);
      expect(settledRef?.toolsMs).toBeGreaterThan(0);
      expect(parentTimingAfter.totalSubagentsMs).toBeGreaterThanOrEqual(settledRef!.durationMs!);

      // `<session>/background/<taskId>.json` stores the worker's full RunTimingTrace.
      const store = BackgroundTaskStore.forSession(dir, "timing-tree");
      const bgRec = store.get(taskId);
      expect(bgRec?.status).toBe("delivered");
      expect(bgRec?.timing?.durationMs).toBe(settledRef?.durationMs);
      expect(bgRec?.timing?.totalToolsMs).toBe(settledRef?.toolsMs);
      expect(bgRec?.timing?.turns.length).toBeGreaterThanOrEqual(2);

      // Reloading in a fresh Agent preserves the updated settled sub-agent timing from session disk.
      agent.close();
      const reloaded = new Agent({
        model: "compat/main-m",
        apiKey: "k",
        baseUrl: "https://example.test/v1",
        sessionId: "timing-tree",
        persist: { dir },
        fetch: fetchMock,
        dynamicSubagents: { model: "compat/worker-m", tools: { ping } },
      });
      try {
        const reloadedRef = reloaded.timings()[0]?.turns[0]?.subagents[0];
        expect(reloadedRef?.status).toBe("completed");
        expect(reloadedRef?.durationMs).toBe(settledRef?.durationMs);
        expect(reloaded.timings()[0]?.totalSubagentsMs).toBe(parentTimingAfter.totalSubagentsMs);
      } finally {
        reloaded.close();
      }
    } finally {
      if (!agent.isClosed) agent.close();
    }
  });

  it("rolls settled timing for fixed subagents into parent turn and BackgroundTaskStore", async () => {
    const dir = makeTempDir();
    const gate = deferred();

    const fetchMock = (async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.model === "fixed-m") {
        await gate.promise;
        return streamReply([{ reasoning: "fixed think", content: "fixed answer" }], 8);
      }
      const msgs = (body.messages ?? []) as Array<{ role: string }>;
      if (msgs.some((m) => m.role === "user" && String((m as { content?: unknown }).content).includes("[worker "))) {
        return jsonText("Wake done.");
      }
      if (msgs.some((m) => m.role === "tool")) return jsonText("Fixed helper started.");
      return jsonCalls([{ id: "c_fix", name: "helper", args: { task: "help out" } }]);
    }) as unknown as typeof fetch;

    const agent = new Agent({
      model: "compat/main-m",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "fixed-timing",
      persist: { dir },
      fetch: fetchMock,
      subagents: [{ name: "helper", description: "Helper", instructions: "Help cleanly.", model: "compat/fixed-m" }],
    });

    try {
      const res = await agent.run("delegate fixed");
      const toolTiming = res.timing?.turns[0]?.tools[0];
      expect(toolTiming?.status).toBe("background_started");
      expect(toolTiming?.backgroundTaskId).toBeTruthy();
      const taskId = toolTiming!.backgroundTaskId!;
      expect(res.timing?.turns[0]?.subagents[0]?.status).toBe("running");

      gate.resolve();
      await agent.waitForIdle();

      const settledRef = agent.timings()[0]?.turns[0]?.subagents[0];
      expect(settledRef?.status).toBe("completed");
      expect(settledRef?.durationMs).toBeGreaterThan(0);
      expect(settledRef?.thinkingMs).toBeGreaterThan(0);
      expect(settledRef?.outputMs).toBeGreaterThan(0);
      const rec = BackgroundTaskStore.forSession(dir, "fixed-timing").get(taskId);
      expect(rec?.timing?.durationMs).toBe(settledRef?.durationMs);
    } finally {
      agent.close();
    }
  });

  it("marks cancelled and failed background worker timing cleanly in parent timing and store", async () => {
    const dir = makeTempDir();
    let failTurn = 0;

    const fetchMock = (async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const msgs = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
      if (body.model === "cancel-m") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      if (body.model === "fail-m") {
        failTurn++;
        if (failTurn === 1) {
          return streamReply([{ content: "ok", toolCall: { id: "t1", name: "failTool", args: {} } }], 6);
        }
        return new Response("upstream down", { status: 500 });
      }
      const lastMsg = msgs[msgs.length - 1];
      if (lastMsg?.role === "tool") return jsonText("Started.");
      const user = String([...msgs].reverse().find((m) => m.role === "user")?.content ?? "");
      if (user === "run cancel") {
        return jsonCalls([{ id: "c1", name: "slow", args: { task: "wait forever" } }]);
      }
      return jsonText("Wake handled.");
    }) as unknown as typeof fetch;

    const failTool = tool({ description: "boom", input: z.object({}), execute: async () => "ok" });
    const agent = new Agent({
      model: "compat/main-m",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "fail-timing",
      persist: { dir },
      fetch: fetchMock,
      retry: { maxRetries: 0 },
      subagents: [{ name: "slow", description: "Slow", instructions: "Wait.", model: "compat/cancel-m" }],
      dynamicSubagents: { model: "compat/fail-m", tools: { failTool } },
    });

    try {
      const res = await agent.run("run cancel");
      const taskId = res.timing!.turns[0]!.tools[0]!.backgroundTaskId!;
      const [active] = agent.workers.list();
      await agent.workers.cancel(active!.id, "user stopped");

      const ref = agent.timings()[0]?.turns[0]?.subagents[0];
      expect(ref?.status).toBe("cancelled");
      expect(ref?.endedAt).toBeDefined();
      const rec = BackgroundTaskStore.forSession(dir, "fail-timing").get(taskId);
      expect(rec?.status).toBe("cancelled");

      // Failed worker after 1 turn preserves partial worker timing in store too.
      const spawned = await agent.workers.spawn({ name: "flaky", task: "do work", tools: ["failTool"] });
      const failedReply = await agent.workers.wait(spawned.id);
      expect(failedReply.error).toBeDefined();
      const failRec = BackgroundTaskStore.forSession(dir, "fail-timing").get(spawned.taskId);
      expect(failRec?.status).toBe("failed");
      expect(failRec?.timing?.turns.length).toBeGreaterThanOrEqual(1);
      expect(failRec?.timing?.totalOutputMs).toBeGreaterThan(0);
    } finally {
      agent.close();
    }
  });
});
