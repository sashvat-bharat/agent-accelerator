import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import {
  Agent,
  type AgentResponse,
  BackgroundTaskStore,
  type BackgroundWakeInfo,
  tool,
} from "../src/index.ts";
import { sseFrame } from "./helpers.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "aa-cont-e2e-"): string {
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

const usage = { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 };

function reply(body: Record<string, unknown>, text: string, reasoning?: string): Response {
  if (body.stream) {
    return new Response(
      (reasoning ? sseFrame({ id: "r", choices: [{ delta: { reasoning_content: reasoning } }] }) : "") +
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

function toolReply(
  body: Record<string, unknown>,
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>
): Response {
  if (body.stream) {
    return new Response(
      calls
        .map((c, index) =>
          sseFrame({
            id: "r",
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index, id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } },
                  ],
                },
              },
            ],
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
            tool_calls: calls.map((c) => ({
              id: c.id,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          },
        },
      ],
      usage,
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function msgText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === "object" && p && "text" in p ? String((p as { text?: unknown }).text ?? "") : "")).join("");
  return String(content ?? "");
}

describe("continuous User <-> Main Agent <-> background subagents end-to-end", () => {
  it("supports concurrent fixed + dynamic launches, non-blocking side chat, mid-run steering, cache prefix invariance, auto-wake, and persisted timing trees", async () => {
    const dir = makeTempDir();
    const backendTurn1Done = deferred();
    const backendTurn2Gate = deferred();
    const frontendGate = deferred();
    const reviewerTurn1Done = deferred();
    const reviewerTurn2Gate = deferred();

    const mainRequests: Array<Record<string, unknown>> = [];
    const wakeEvents: Array<{ info: BackgroundWakeInfo; res: Promise<AgentResponse> }> = [];

    let backendId = "";
    let reviewerId = "";

    const inspectCode = tool({
      description: "inspect files",
      input: z.object({ area: z.string() }),
      execute: async () => "inspected",
    });

    const fetchMock = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const msgs = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
      const sys = msgText(msgs[0]?.content);
      const users = msgs.filter((m) => m.role === "user").map((m) => msgText(m.content));

      // Fixed sub-agent: reviewer
      if (sys.includes("Review architecture choices.")) {
        if (users.some((u) => u.includes("Check Y instead of X"))) {
          return reply(body, "Reviewer approved Y.", "checking Y");
        }
        reviewerTurn1Done.resolve();
        await reviewerTurn2Gate.promise;
        // Signal another quick step so steerInbox is drained before final stop.
        if (!msgs.some((m) => m.role === "tool")) {
          return reply(body, "Reviewer preliminary ok.", "thinking review");
        }
        return reply(body, "Reviewer finished.");
      }

      // Dynamic workers
      if (sys.includes("Build backend API.")) {
        if (users.some((u) => u.includes("Switch X to Y"))) {
          return reply(body, "Backend built Y.", "designing Y");
        }
        if (!msgs.some((m) => m.role === "tool")) {
          backendTurn1Done.resolve();
          await backendTurn2Gate.promise;
          return toolReply(body, [{ id: "wb1", name: "inspect_code", args: { area: "api" } }]);
        }
        return reply(body, "Backend finished X.");
      }

      if (sys.includes("Design UI.")) {
        await frontendGate.promise;
        return reply(body, "Frontend wireframe ready.", "sketching UI");
      }

      // Main Agent
      mainRequests.push(structuredClone(body));
      const lastMsg = msgs[msgs.length - 1];
      const lastUser = users[users.length - 1] ?? "";

      if (lastUser.includes("Launch full feature team")) {
        if (lastMsg?.role === "tool") return reply(body, "Team launched (backend, frontend, reviewer); ask me anything while they work.");
        return toolReply(body, [
          {
            id: "cm_1",
            name: "subagents",
            args: { command: "spawn", name: "backend", instructions: "Build backend API.", task: "Implement X", tools: ["inspect_code"] },
          },
          {
            id: "cm_2",
            name: "subagents",
            args: { command: "spawn", name: "frontend", instructions: "Design UI.", task: "Sketch dashboard" },
          },
          {
            id: "cm_3",
            name: "reviewer",
            args: { task: "Review X plan" },
          },
        ]);
      }

      if (lastUser === "What stack are we targeting?") {
        return reply(body, "We are targeting TypeScript on Bun.");
      }

      if (lastUser.includes("Switch the target from X to Y")) {
        if (lastMsg?.role === "tool") return reply(body, "Redirected backend and reviewer to Y.");
        return toolReply(body, [
          { id: "cm_s1", name: "subagents", args: { command: "steer", id: backendId, task: "Switch X to Y" } },
          { id: "cm_s2", name: "reviewer", args: { id: reviewerId, task: "Check Y instead of X" } },
        ]);
      }

      return reply(body, "Synthesized all delivered worker outputs.");
    }) as unknown as typeof fetch;

    const reviewer = new Agent({
      name: "reviewer",
      description: "Architecture reviewer",
      instructions: "Review architecture choices.",
      model: "compat/rev-m",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
    });

    const main = new Agent({
      name: "Lead",
      instructions: "Root orchestrator with immutable system prompt.",
      model: "compat/main-m",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "cont-e2e",
      persist: { dir },
      fetch: fetchMock,
      dynamicSubagents: { model: "compat/dyn-m", tools: { inspect_code: inspectCode }, maxSpawn: 4 },
      subagents: [reviewer],
      onWake: (stream, info) => {
        wakeEvents.push({ info, res: stream.result() });
      },
    });

    try {
      // Turn 1: Main launches 3 concurrent subagents and returns immediately.
      const t1 = await main.run("Launch full feature team");
      expect(t1.text).toContain("Team launched");

      const runningList = main.workers.list();
      expect(runningList).toHaveLength(3);
      backendId = runningList.find((w) => w.name === "backend")!.id;
      const frontendId = runningList.find((w) => w.name === "frontend")!.id;
      reviewerId = runningList.find((w) => w.name === "reviewer")!.id;

      // Wait until backend & reviewer reach their gated points, while frontend also stays active.
      await backendTurn1Done.promise;
      await reviewerTurn1Done.promise;

      // Turn 2: Continuous user side-chat while subagents run concurrently.
      const t2 = await main.run("What stack are we targeting?");
      expect(t2.text).toBe("We are targeting TypeScript on Bun.");

      // Turn 3: User instructs Main Agent to redirect active workers mid-turn.
      const t3 = await main.run("Switch the target from X to Y");
      expect(t3.text).toBe("Redirected backend and reviewer to Y.");

      // Unblock backend (completes tool turn -> drains steerInbox -> answers "Backend built Y.") & frontend.
      backendTurn2Gate.resolve();
      frontendGate.resolve();
      reviewerTurn2Gate.resolve();

      await main.waitForIdle();
      // For reviewer (no tool loop on turn 1), if steer queued right behind turn 1 before finish, waitForIdle drains it cleanly.
      expect(wakeEvents.length).toBeGreaterThanOrEqual(1);
      const wakeResults = await Promise.all(wakeEvents.map((w) => w.res));
      expect(wakeResults.some((r) => r.text.includes("Synthesized"))).toBe(true);

      // Verify prompt-cache invariants: system prompt & tools never changed, and messages[] stayed strictly append-only.
      const baseSys = JSON.stringify((mainRequests[0]!.messages as unknown[])[0]);
      const baseTools = JSON.stringify(mainRequests[0]!.tools);
      for (const req of mainRequests) {
        expect(JSON.stringify((req.messages as unknown[])[0])).toBe(baseSys);
        expect(JSON.stringify(req.tools)).toBe(baseTools);
      }
      for (let i = 1; i < mainRequests.length; i++) {
        const prev = mainRequests[i - 1]!.messages as unknown[];
        const curr = mainRequests[i]!.messages as unknown[];
        expect(curr.length).toBeGreaterThan(prev.length);
        expect(curr.slice(0, prev.length)).toEqual(prev);
      }

      // Verify BackgroundTaskStore durability & steer records.
      const store = BackgroundTaskStore.forSession(dir, "cont-e2e");
      const allTasks = store.list();
      expect(allTasks).toHaveLength(3);
      expect(store.listUndelivered()).toHaveLength(0);
      expect(allTasks.every((t) => t.status === "delivered")).toBe(true);

      const backendRec = allTasks.find((t) => t.workerId === backendId)!;
      const frontendRec = allTasks.find((t) => t.workerId === frontendId)!;
      const reviewerRec = allTasks.find((t) => t.workerId === reviewerId)!;
      expect(backendRec.kind).toBe("dynamic");
      expect(backendRec.steers.map((s) => s.text)).toEqual(["Switch X to Y"]);
      expect(backendRec.result?.text).toContain("Backend built Y.");
      expect(backendRec.timing?.turns.length).toBeGreaterThanOrEqual(2);
      expect(frontendRec.kind).toBe("dynamic");
      expect(reviewerRec.kind).toBe("fixed");
      expect(reviewerRec.steers.map((s) => s.text)).toEqual(["Check Y instead of X"]);

      // Verify hierarchical parent timing trace on Turn 1 was updated cleanly across dynamic + fixed workers.
      const run1Timing = main.timings()[0]!;
      expect(run1Timing.turns[0]?.subagents).toHaveLength(3);
      expect(run1Timing.turns[0]?.subagents.every((s) => s.status === "completed" && (s.durationMs ?? 0) > 0)).toBe(true);
      expect(run1Timing.totalSubagentsMs).toBeGreaterThan(0);

      // Verify launch & steer tools recorded matching backgroundTaskIds.
      const steerToolTimings = main.timings()[2]?.turns[0]?.tools ?? [];
      expect(steerToolTimings.map((t) => t.backgroundTaskId).sort()).toEqual([backendRec.id, reviewerRec.id].sort());

      // Verify usage accounting has every worker + main call without double counting.
      const report = main.usageReport();
      expect(report.workers.map((w) => w.name).sort()).toEqual(["backend", "frontend", "reviewer"]);
      expect(report.total.tokens.total).toBe(report.agent.tokens.total + report.workers.reduce((sum, w) => sum + w.tokens.total, 0));

      // Verify reload onto a fresh Agent preserves full session history, timings, and zero pending work.
      main.close();
      const reloaded = new Agent({
        model: "compat/main-m",
        apiKey: "k",
        baseUrl: "https://example.test/v1",
        sessionId: "cont-e2e",
        persist: { dir },
        fetch: fetchMock,
        dynamicSubagents: { model: "compat/dyn-m", tools: { inspect_code: inspectCode }, maxSpawn: 4 },
        subagents: [reviewer],
      });
      try {
        expect(reloaded.interrupted()).toHaveLength(0);
        expect(reloaded.timings()[0]?.turns[0]?.subagents.every((s) => s.status === "completed")).toBe(true);
        expect(reloaded.context.messages.length).toBeGreaterThanOrEqual(10);
      } finally {
        reloaded.close();
      }
    } finally {
      if (!main.isClosed) main.close();
    }
  });
});
