import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { Agent, tool, ValidationError } from "../src/index.ts";
import { BackgroundTaskStore } from "../src/session/background.ts";
import { sseFrame } from "./helpers.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "aa-workers-bg-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 };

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

const lastUser = (body: Record<string, unknown>): string => {
  const msgs = body.messages as Array<{ role: string; content: unknown }>;
  return String([...msgs].reverse().find((m) => m.role === "user")?.content ?? "");
};

describe("non-blocking dynamic workers and mid-run steer", () => {
  it("allows continuous User <-> Main Agent turns while subagents work in the background and persists steers", async () => {
    const root = makeTempDir();
    let releaseWorkerTool!: () => void;
    const workerGate = new Promise<void>((r) => (releaseWorkerTool = r));
    let workerToolEntered!: () => void;
    const workerEntered = new Promise<void>((r) => (workerToolEntered = r));
    const workerBodies: Array<Record<string, unknown>> = [];
    let spawnedWorkerId = "";

    const slowProbe = tool({
      description: "Slow research step",
      input: z.object({ topic: z.string() }),
      execute: async () => {
        workerToolEntered();
        await workerGate;
        return "probe-done";
      },
    });

    const fetchMock = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (body.model === "w") {
        workerBodies.push(body);
        const msgs = body.messages as Array<{ role: string; content: unknown }>;
        if (!msgs.some((m) => m.role === "tool")) {
          return toolReply(body, [{ id: "wt_1", name: "slow_probe", args: { topic: "X" } }]);
        }
        return reply(body, `final:${lastUser(body)}`);
      }
      const prompt = lastUser(body);
      const msgs = body.messages as Array<{ role: string; content: unknown }>;
      if (prompt.includes("Start research")) {
        const last = msgs[msgs.length - 1];
        if (last?.role === "tool") {
          const match = /\[worker (\S+)\]/.exec(String(last.content));
          spawnedWorkerId = match?.[1] ?? "";
          return reply(body, `Started worker ${spawnedWorkerId} in the background.`);
        }
        return toolReply(body, [{ id: "p_1", name: "subagents", args: { command: "spawn", name: "researcher", instructions: "Research deeply.", task: "Investigate X", tools: ["slow_probe"] } }]);
      }
      if (prompt.includes("Change X to Y")) {
        const last = msgs[msgs.length - 1];
        if (last?.role === "tool") return reply(body, `Redirected: ${String(last.content)}`);
        return toolReply(body, [{ id: "p_2", name: "subagents", args: { command: "steer", id: spawnedWorkerId, task: "Change X to Y now" } }]);
      }
      return reply(body, `Chat reply: ${prompt}`);
    }) as unknown as typeof fetch;

    const agent = new Agent({
      model: "groq/p",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "main-1",
      persist: { dir: root },
      dynamicSubagents: { model: "groq/w", maxSpawn: 4, tools: { slow_probe: slowProbe } },
      fetch: fetchMock,
    });

    // Turn 1: Main agent spawns researcher and responds immediately while worker is blocked on `slow_probe`.
    const r1 = await agent.run("Start research on X");
    expect(r1.text).toContain("Started worker");
    expect(spawnedWorkerId).toMatch(/^researcher-/);
    await workerEntered;

    const infoWhileRunning = agent.workers.list();
    expect(infoWhileRunning).toHaveLength(1);
    expect(infoWhileRunning[0]?.busy).toBe(true);
    const activeTaskId = infoWhileRunning[0]!.activeTaskId!;
    expect(activeTaskId).toBeTruthy();

    // `list` shows `[running <taskId>]`, and `message` while busy guides to `steer`.
    const listOut = String(await agent.tools["subagents"]!.execute({ command: "list" }, { toolCallId: "l1", log: () => {}, stop: () => { throw new Error("stop"); } } as never));
    expect(listOut).toContain(`[running ${activeTaskId}]`);
    const busyMsg = String(await agent.tools["subagents"]!.execute({ command: "message", id: spawnedWorkerId, task: "nope" }, { toolCallId: "m1", log: () => {}, stop: () => { throw new Error("stop"); } } as never));
    expect(busyMsg).toContain("steer()");

    // Turn 2: User continues chatting freely with Main Agent while worker is still running.
    const r2 = await agent.run("By the way, what time is our meeting?");
    expect(r2.text).toBe("Chat reply: By the way, what time is our meeting?");
    expect(agent.workers.list()[0]?.busy).toBe(true);

    // Turn 3: User tells Main Agent to steer the worker mid-run ("Change X to Y").
    const r3 = await agent.run("Change X to Y");
    expect(r3.text).toContain("steered mid-run");

    // Durable `<session>/background/<taskId>.json` already persisted the steer while running.
    const store = BackgroundTaskStore.forSession(root, "main-1");
    const runningRec = store.get(activeTaskId);
    expect(runningRec?.status).toBe("running");
    expect(runningRec?.steers).toHaveLength(1);
    expect(runningRec?.steers[0]?.text).toBe("Change X to Y now");

    // Let worker finish Turn 1 tool -> receives steered prompt before Turn 2 without restarting!
    releaseWorkerTool();
    const [workerReply] = await agent.workers.waitAll();
    expect(workerReply?.text).toBe("final:Change X to Y now");
    expect(workerBodies).toHaveLength(2);
    // Original Turn 1 history stays intact cleanly with appended steer.
    expect(JSON.stringify(workerBodies[1]?.messages)).toContain("probe-done");
    expect(JSON.stringify(workerBodies[1]?.messages)).toContain("Change X to Y now");

    const completedRec = store.get(activeTaskId);
    expect(completedRec?.status).toBe("completed");
    expect(completedRec?.result?.text).toBe("final:Change X to Y now");
    expect(completedRec?.steers).toHaveLength(1);
  });

  it("cancels an active background worker via cancel() and records cancelled status durably", async () => {
    const root = makeTempDir();
    let seenSignal!: AbortSignal;
    let entered!: () => void;
    const waitEntered = new Promise<void>((r) => (entered = r));

    const fetchMock = (async (_url: string, init: RequestInit) => {
      seenSignal = init.signal as AbortSignal;
      entered();
      return new Promise<Response>((_, reject) => {
        seenSignal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      });
    }) as unknown as typeof fetch;

    const agent = new Agent({
      model: "groq/p",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "main-cancel",
      persist: { dir: root },
      dynamicSubagents: { model: "groq/w", maxSpawn: 2 },
      fetch: fetchMock,
    });

    const launch = await agent.workers.spawn({ name: "cancellable", task: "hang forever" });
    expect(launch.status).toBe("running");
    await waitEntered;

    const cancelled = await agent.workers.cancel(launch.id, "no longer needed");
    expect(cancelled?.error).toBeDefined();
    expect(agent.workers.list()[0]?.busy).toBe(false);

    const rec = BackgroundTaskStore.forSession(root, "main-cancel").get(launch.taskId);
    expect(rec?.status).toBe("cancelled");
    expect(() => agent.workers.steer(launch.id, "late")).toThrow(ValidationError);
  });
});
