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

    await agent.waitForIdle();
    const completedRec = store.get(activeTaskId);
    expect(completedRec?.status).toBe("delivered");
    expect(completedRec?.result?.text).toBe("final:Change X to Y now");
    expect(completedRec?.steers).toHaveLength(1);
    agent.close();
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

  it("runs fixed subagents non-blocking by default, persists under workers/ + background/, and supports mid-run steering via <worker>({ id, task }), subagents steer, and workers.steer", async () => {
    const root = makeTempDir();
    let releaseFixedTool!: () => void;
    const fixedGate = new Promise<void>((r) => (releaseFixedTool = r));
    let fixedToolEntered!: () => void;
    const fixedEntered = new Promise<void>((r) => (fixedToolEntered = r));
    const fixedBodies: Array<Record<string, unknown>> = [];
    let fixedWorkerId = "";

    const holdStep = tool({
      description: "Hold step",
      input: z.object({}),
      execute: async () => {
        fixedToolEntered();
        await fixedGate;
        return "step-done";
      },
    });

    const fetchMock = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (body.model === "f") {
        fixedBodies.push(body);
        const msgs = body.messages as Array<{ role: string; content: unknown }>;
        if (!msgs.some((m) => m.role === "tool")) {
          return toolReply(body, [{ id: "ft_1", name: "hold_step", args: {} }]);
        }
        return reply(body, `fixed-final:${lastUser(body)}`);
      }
      const prompt = lastUser(body);
      const msgs = body.messages as Array<{ role: string; content: unknown }>;
      if (prompt === "Start fixed worker") {
        const last = msgs[msgs.length - 1];
        if (last?.role === "tool") {
          const match = /\[worker (\S+)\]/.exec(String(last.content));
          fixedWorkerId = match?.[1] ?? "";
          return reply(body, `Dispatched ${fixedWorkerId}.`);
        }
        return toolReply(body, [{ id: "p_f1", name: "analyst", args: { task: "Analyze A" } }]);
      }
      if (prompt === "Steer fixed via own tool") {
        const last = msgs[msgs.length - 1];
        if (last?.role === "tool") return reply(body, String(last.content));
        return toolReply(body, [{ id: "p_f2", name: "analyst", args: { id: fixedWorkerId, task: "Pivot to B" } }]);
      }
      if (prompt === "Steer fixed via subagents tool") {
        const last = msgs[msgs.length - 1];
        if (last?.role === "tool") return reply(body, String(last.content));
        return toolReply(body, [{ id: "p_f3", name: "subagents", args: { command: "steer", id: fixedWorkerId, task: "Also check C" } }]);
      }
      return reply(body, `User said: ${prompt}`);
    }) as unknown as typeof fetch;

    const analyst = new Agent({
      name: "analyst",
      description: "Analyzes data",
      instructions: "Analyze concisely.",
      model: "groq/f",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      tools: { hold_step: holdStep },
      fetch: fetchMock,
    });

    const lead = new Agent({
      model: "groq/p",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "lead-fixed",
      persist: { dir: root },
      subagents: [analyst],
      dynamicSubagents: { model: "groq/w", enabled: true },
      fetch: fetchMock,
    });

    const r1 = await lead.run("Start fixed worker");
    expect(r1.text).toContain("Dispatched analyst-");
    expect(fixedWorkerId).toMatch(/^analyst-/);
    await fixedEntered;

    // Visible in active list while running, and free conversation continues uninterrupted.
    const activeInfo = lead.workers.list().find((w) => w.id === fixedWorkerId);
    expect(activeInfo?.kind).toBe("fixed");
    expect(activeInfo?.busy).toBe(true);
    const taskId = activeInfo!.activeTaskId!;
    expect((await lead.run("How is it going?")).text).toBe("User said: How is it going?");

    // Steer all 3 ways: fixed `<worker>({ id, task })`, `subagents({ command: "steer" })`, and `workers.steer(...)`.
    expect((await lead.run("Steer fixed via own tool")).text).toContain("steered mid-run");
    expect((await lead.run("Steer fixed via subagents tool")).text).toContain("steered mid-run");
    expect(lead.workers.steer(fixedWorkerId, "Programmatic steer D").status).toBe("steered");

    const store = BackgroundTaskStore.forSession(root, "lead-fixed");
    const midRec = store.get(taskId);
    expect(midRec?.kind).toBe("fixed");
    expect(midRec?.status).toBe("running");
    expect(midRec?.steers.map((s) => s.text)).toEqual(["Pivot to B", "Also check C", "Programmatic steer D"]);
    // Persisted session exists under `<parentSession>/workers/<workerSessionId>/`.
    const workerSessionDir = path.join(root, "lead-fixed", "workers", midRec!.workerSessionId);
    expect(fs.existsSync(path.join(workerSessionDir, "worker.json"))).toBe(true);

    releaseFixedTool();
    const replies = await lead.waitForSubagents();
    const fixedReply = replies.find((r) => r.id === fixedWorkerId);
    expect(fixedReply?.text).toContain("fixed-final:");
    expect(fixedBodies).toHaveLength(2);
    expect(JSON.stringify(fixedBodies[1]?.messages)).toContain("step-done");
    expect(JSON.stringify(fixedBodies[1]?.messages)).toContain("Programmatic steer D");

    await lead.waitForIdle();
    // Once settled, fixed worker leaves `workers.list()`, unlocks its folder, and reports usage once under `fixedWorkerNodes` (never double-counted).
    expect(lead.workers.list().some((w) => w.id === fixedWorkerId)).toBe(false);
    expect(fs.existsSync(path.join(workerSessionDir, ".lock"))).toBe(false);
    expect(store.get(taskId)?.status).toBe("delivered");
    const report = lead.usageReport();
    expect(report.workers.map((w) => [w.id, w.status, w.turns])).toEqual([["analyst", "fixed", 2]]);
    expect(report.total.turns).toBe(10); // 7 initial + 1 auto-wake lead turns + 2 fixed worker turns, counted once
    lead.close();
  });

  it("rejects steering another worker from a fixed tool and does not persist refused steers", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "aa-steer-guard-"));
    tempDirs.push(root);
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowTool = tool({
      name: "hold",
      description: "Wait until released",
      input: z.object({}),
      execute: async () => {
        enteredResolve();
        await gate;
        return "done";
      },
    });
    const helper = new Agent({
      name: "helper",
      description: "Fixed helper",
      instructions: "Help",
      model: "groq/w",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      tools: { hold: slowTool },
    });
    const fetchMock = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { messages: Array<{ role: string }> };
      const answered = body.messages.some((m) => m.role === "tool");
      return new Response(
        JSON.stringify(
          answered
            ? { id: "r", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
            : { id: "r", choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "hold", arguments: "{}" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
        ),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const lead = new Agent({
      model: "groq/p",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "lead-guard",
      persist: { dir: root },
      subagents: [helper],
      dynamicSubagents: { model: "groq/w", enabled: true, tools: { hold: slowTool } },
      fetch: fetchMock,
    });

    const dyn = await lead.workers.spawn({ name: "dyn", instructions: "i", task: "go", tools: ["hold"] });
    await entered;

    // A fixed tool must refuse a dynamic worker's id.
    expect(() => lead.workers.steerFixed(dyn.id, "helper", "wrong target")).toThrow(ValidationError);

    // Fill the worker's steer inbox (limit 20); the 21st refused steer must not be recorded on disk.
    for (let i = 1; i <= 20; i++) {
      expect(lead.workers.steer(dyn.id, `steer-${i}`).status).toBe("steered");
    }
    expect(() => lead.workers.steer(dyn.id, "steer-21")).toThrow();

    const store = BackgroundTaskStore.forSession(root, "lead-guard");
    expect(store.get(dyn.taskId)?.steers).toHaveLength(20);
    expect(store.get(dyn.taskId)?.steers.some((s) => s.text === "steer-21")).toBe(false);

    release();
    await lead.waitForSubagents();
    await lead.waitForIdle();
    lead.close();
  });
});
