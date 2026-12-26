import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, BackgroundTaskStore, type BackgroundWakeInfo } from "../src/index.ts";
import { sseFrame } from "./helpers.ts";

const roots: string[] = [];
const children: Array<{ kill: (signal?: NodeJS.Signals | number) => void }> = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGKILL");
    } catch {
      // child already exited
    }
  }
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

const repo = path.resolve(import.meta.dir, "..");
const srcIndex = path.resolve(import.meta.dir, "../src/index.ts");
const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 };

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-bg-rec-"));
  roots.push(dir);
  return dir;
}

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

function lastUser(body: Record<string, unknown>): string {
  const msgs = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
  return String([...msgs].reverse().find((m) => m.role === "user")?.content ?? "");
}

async function crashChild(body: string, env: Record<string, string>): Promise<string> {
  const code = `import { Agent, setConfigs } from ${JSON.stringify(srcIndex)};\nsetConfigs({ values: { catalog_refresh: "off" } });\n${body}`;
  const child = Bun.spawn(["bun", "-e", code], {
    cwd: repo,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(child);
  const reader = child.stdout.getReader();
  let seen = "";
  while (!seen.includes("ready")) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`child ended early: ${await new Response(child.stderr).text()}`);
    seen += new TextDecoder().decode(value);
  }
  child.kill("SIGKILL");
  await child.exited;
  return seen;
}

const CHILD_BASE = `model: "groq/test-model", apiKey: "k", baseUrl: "https://example.test/v1", sessionId: "bgcrash"`;

describe("background sub-agent crash recovery (SIGKILL)", () => {
  it("resumes a running dynamic worker after SIGKILL (resume: automatic) and wakes parent with result", async () => {
    const root = tmp();
    await crashChild(
      `const fetchImpl = async (_u, init) => {
        const body = JSON.parse(String(init.body));
        const hasSubagents = body.tools?.some((t) => t.function.name === "subagents");
        const msgs = body.messages ?? [];
        if (hasSubagents && !String(body.messages?.[0]?.content ?? "").includes("Research deeply.")) {
          if (msgs.some((m) => m.role === "tool")) {
            return new Response(JSON.stringify({
              id: "r",
              choices: [{ message: { role: "assistant", content: "Started researcher." }, finish_reason: "stop" }],
              usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
            }), { status: 200, headers: { "content-type": "application/json" } });
          }
          return new Response(JSON.stringify({
            id: "r",
            choices: [{
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "c1", type: "function", function: { name: "subagents", arguments: JSON.stringify({ command: "spawn", name: "researcher", instructions: "Research deeply.", task: "do deep research" }) } }]
              }
            }],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        setTimeout(() => console.log("ready"), 60);
        return new Promise(() => {});
      };
      const agent = new Agent({
        ${CHILD_BASE},
        persist: { dir: process.env.ROOT },
        fetch: fetchImpl,
        dynamicSubagents: { enabled: true, model: "groq/test-model" }
      });
      await agent.run("delegate");`,
      { ROOT: root }
    );

    const storeBefore = BackgroundTaskStore.forSession(root, "bgcrash");
    const activeBefore = storeBefore.listActive();
    expect(activeBefore).toHaveLength(1);
    const savedTaskId = activeBefore[0]!.id;

    const workerCalls: string[] = [];
    const wakePrompts: string[] = [];
    const wakeInfos: BackgroundWakeInfo[] = [];

    const agent = new Agent({
      model: "groq/test-model",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "bgcrash",
      persist: { dir: root },
      dynamicSubagents: { enabled: true, model: "groq/test-model" },
      onWake: (_stream, info) => wakeInfos.push(info),
      fetch: (async (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (String((body.messages as Array<{ content?: unknown }>)?.[0]?.content ?? "").includes("Research deeply.")) {
          workerCalls.push(lastUser(body));
          return reply(body, "deep findings");
        }
        wakePrompts.push(lastUser(body));
        return reply(body, "Delivered: deep findings");
      }) as unknown as typeof fetch,
    });

    try {
      await agent.waitForIdle();
      expect(workerCalls).toEqual(["do deep research"]);
      expect(wakeInfos).toHaveLength(1);
      expect(wakeInfos[0]?.taskId).toBe(savedTaskId);
      expect(wakeInfos[0]?.kind).toBe("dynamic");
      expect(wakeInfos[0]?.status).toBe("completed");
      expect(wakePrompts[0]).toContain("deep findings");

      const storeAfter = BackgroundTaskStore.forSession(root, "bgcrash");
      expect(storeAfter.listActive()).toHaveLength(0);
      expect(storeAfter.listUndelivered()).toHaveLength(0);
      expect(storeAfter.get(savedTaskId)?.status).toBe("delivered");
      expect(agent.usageReport().total.tokens.total).toBe(24);
    } finally {
      agent.close();
    }
  });

  it("resumes a running fixed sub-agent after SIGKILL (resume: explicit), absorbs fixed usage, and wakes parent", async () => {
    const root = tmp();
    await crashChild(
      `const fetchImpl = async (_u, init) => {
        const body = JSON.parse(String(init.body));
        const sys = String(body.messages?.[0]?.content ?? "");
        const msgs = body.messages ?? [];
        if (sys.includes("Helper carefully.")) {
          setTimeout(() => console.log("ready"), 60);
          return new Promise(() => {});
        }
        if (msgs.some((m) => m.role === "tool")) {
          return new Response(JSON.stringify({
            id: "r",
            choices: [{ message: { role: "assistant", content: "Started helper." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({
          id: "r",
          choices: [{
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "c_fix", type: "function", function: { name: "helper", arguments: JSON.stringify({ task: "run fixed task" }) } }]
            }
          }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
        }), { status: 200, headers: { "content-type": "application/json" } });
      };
      const agent = new Agent({
        ${CHILD_BASE},
        persist: { dir: process.env.ROOT },
        fetch: fetchImpl,
        subagents: [{ name: "helper", description: "Helper.", instructions: "Helper carefully.", model: "groq/test-model" }]
      });
      await agent.run("delegate fixed");`,
      { ROOT: root }
    );

    const storeBefore = BackgroundTaskStore.forSession(root, "bgcrash");
    const active = storeBefore.listActive();
    expect(active).toHaveLength(1);
    expect(active[0]?.kind).toBe("fixed");
    const savedTaskId = active[0]!.id;

    let requestsBeforeResume = 0;
    const wakeInfos: BackgroundWakeInfo[] = [];
    const wakeTexts: string[] = [];

    const agent = new Agent({
      model: "groq/test-model",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "bgcrash",
      persist: { dir: root },
      resume: "explicit",
      subagents: [{ name: "helper", description: "Helper.", instructions: "Helper carefully.", model: "groq/test-model" }],
      onWake: (stream, info) => {
        wakeInfos.push(info);
        void stream.result().then((r) => wakeTexts.push(r.text));
      },
      fetch: (async (_u: string, init?: RequestInit) => {
        requestsBeforeResume++;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const sys = String((body.messages as Array<{ content?: unknown }>)?.[0]?.content ?? "");
        if (sys.includes("Helper carefully.")) {
          return reply(body, "fixed result");
        }
        return reply(body, "Parent absorbed fixed result.");
      }) as unknown as typeof fetch,
    });

    try {
      expect(requestsBeforeResume).toBe(0);
      await agent.resume();
      await agent.waitForIdle();

      expect(wakeInfos).toHaveLength(1);
      expect(wakeInfos[0]?.kind).toBe("fixed");
      expect(wakeInfos[0]?.workerName).toBe("helper");
      expect(wakeTexts).toEqual(["Parent absorbed fixed result."]);

      const storeAfter = BackgroundTaskStore.forSession(root, "bgcrash");
      expect(storeAfter.listActive()).toHaveLength(0);
      expect(storeAfter.get(savedTaskId)?.status).toBe("delivered");

      const report = agent.usageReport();
      const fixedLine = report.workers.find((w) => w.name === "helper");
      expect(fixedLine?.tokens.total).toBe(6);
      expect(report.total.tokens.total).toBe(24);
    } finally {
      agent.close();
    }
  });

  it("delivers completed & failed undelivered background tasks on restart without re-running workers", async () => {
    const root = tmp();
    // 1. Seed a normal completed parent turn on disk, then exit cleanly.
    const seed = new Agent({
      model: "groq/test-model",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "bgundeliv",
      persist: { dir: root },
      fetch: (async (_u: string, init?: RequestInit) => reply(JSON.parse(String(init?.body ?? "{}")), "ok")) as unknown as typeof fetch,
    });
    await seed.run("hello");
    seed.close();

    // 2. Write two settled-but-undelivered tasks (one completed, one failed) into `<session>/background/`.
    const store = BackgroundTaskStore.forSession(root, "bgundeliv");
    store.create({
      id: "task-ok",
      kind: "dynamic",
      workerId: "w-ok",
      workerName: "alpha",
      workerSessionId: "bgundeliv__w-ok",
      task: "task ok",
      instructions: "Work.",
      tools: [],
      wake: true,
      startedAt: 100,
    });
    store.markCompleted("task-ok", {
      text: "alpha output",
      metadata: {
        name: "alpha",
        model: "test-model",
        provider: "groq",
        sessionId: "bgundeliv__w-ok",
        parentSessionId: "bgundeliv",
        task: "task ok",
        text: "alpha output",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        durationMs: 5,
        turns: 1,
        toolCalls: [],
      },
    });
    store.create({
      id: "task-err",
      kind: "fixed",
      workerId: "w-err",
      workerName: "beta",
      workerSessionId: "bgundeliv__w-err",
      task: "task err",
      instructions: "Fail.",
      tools: [],
      wake: true,
      startedAt: 101,
    });
    store.markFailed("task-err", "upstream 500");

    // 3. Restart on that session: no worker fetch runs; both deliver coalesced in one wake turn.
    const seenPrompts: string[] = [];
    const wakeInfos: BackgroundWakeInfo[] = [];

    const agent = new Agent({
      model: "groq/test-model",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "bgundeliv",
      persist: { dir: root },
      onWake: (_s, info) => wakeInfos.push(info),
      fetch: (async (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenPrompts.push(lastUser(body));
        return reply(body, "Recovered completed & failed tasks.");
      }) as unknown as typeof fetch,
    });

    try {
      await agent.waitForIdle();
      expect(wakeInfos).toHaveLength(1);
      expect(wakeInfos[0]?.taskIds.sort()).toEqual(["task-err", "task-ok"]);
      expect(seenPrompts).toHaveLength(1);
      expect(seenPrompts[0]).toContain("alpha output");
      expect(seenPrompts[0]).toContain("upstream 500");

      const storeAfter = BackgroundTaskStore.forSession(root, "bgundeliv");
      expect(storeAfter.listUndelivered()).toHaveLength(0);
      expect(storeAfter.get("task-ok")?.status).toBe("delivered");
      expect(storeAfter.get("task-err")?.status).toBe("delivered");
    } finally {
      agent.close();
    }
  });

  it("carries mid-run steer across SIGKILL on the recovered worker and delivers steered answer Y", async () => {
    const root = tmp();
    await crashChild(
      `const fetchImpl = async (_u, init) => {
        const body = JSON.parse(String(init.body));
        const sys = String(body.messages?.[0]?.content ?? "");
        const msgs = body.messages ?? [];
        if (sys.includes("Work iteratively.")) {
          const users = msgs.filter((m) => m.role === "user").map((m) => String(m.content));
          if (!users.some((u) => u.includes("Switch X to Y"))) {
            // Delay turn 1 slightly so the parent steers us while busy, then hang on the second call!
            await new Promise((r) => setTimeout(r, 40));
            return new Response(JSON.stringify({
              id: "r",
              choices: [{
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [{ id: "cw_1", type: "function", function: { name: "subagents", arguments: JSON.stringify({ command: "list" }) } }]
                }
              }],
              usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }
            }), { status: 200, headers: { "content-type": "application/json" } });
          }
          setTimeout(() => console.log("ready"), 60);
          return new Promise(() => {});
        }
        if (msgs.some((m) => m.role === "tool")) {
          return new Response(JSON.stringify({
            id: "r",
            choices: [{ message: { role: "assistant", content: "Spawned worker." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({
          id: "r",
          choices: [{
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "c_spawn", type: "function", function: { name: "subagents", arguments: JSON.stringify({ command: "spawn", name: "builder", instructions: "Work iteratively.", task: "build X" }) } }]
            }
          }],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }
        }), { status: 200, headers: { "content-type": "application/json" } });
      };
      const agent = new Agent({
        ${CHILD_BASE},
        persist: { dir: process.env.ROOT },
        fetch: fetchImpl,
        dynamicSubagents: { enabled: true, model: "groq/test-model" }
      });
      await agent.run("start building X");
      const [w] = agent.workers.list();
      agent.workers.steer(w.id, "Switch X to Y");`,
      { ROOT: root }
    );

    const storeBefore = BackgroundTaskStore.forSession(root, "bgcrash");
    const recBefore = storeBefore.listActive()[0]!;
    expect(recBefore.steers.map((s) => s.text)).toEqual(["Switch X to Y"]);

    const wakePrompts: string[] = [];
    const agent = new Agent({
      model: "groq/test-model",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "bgcrash",
      persist: { dir: root },
      dynamicSubagents: { enabled: true, model: "groq/test-model" },
      fetch: (async (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const sys = String((body.messages as Array<{ content?: unknown }>)?.[0]?.content ?? "");
        if (sys.includes("Work iteratively.")) {
          const users = ((body.messages ?? []) as Array<{ role: string; content: unknown }>)
            .filter((m) => m.role === "user")
            .map((m) => String(m.content));
          expect(users.some((u) => u.includes("Switch X to Y"))).toBe(true);
          return reply(body, "Revised result: built Y");
        }
        wakePrompts.push(lastUser(body));
        return reply(body, "Parent got Y.");
      }) as unknown as typeof fetch,
    });

    try {
      await agent.waitForIdle();
      expect(wakePrompts).toHaveLength(1);
      expect(wakePrompts[0]).toContain("Revised result: built Y");

      const storeAfter = BackgroundTaskStore.forSession(root, "bgcrash");
      const recAfter = storeAfter.get(recBefore.id)!;
      expect(recAfter.status).toBe("delivered");
      expect(recAfter.steers.map((s) => s.text)).toEqual(["Switch X to Y"]);
    } finally {
      agent.close();
    }
  });

  it("marks non-wake running task records as failed on restart instead of leaving them running forever", async () => {
    const root = tmp();
    const seed = new Agent({
      model: "groq/test-model",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "bgcrash",
      persist: { dir: root },
      dynamicSubagents: { enabled: true, model: "groq/test-model" },
      fetch: (async () => reply({}, "seeded")) as unknown as typeof fetch,
    });
    await seed.run("hi");
    seed.close();

    const store = BackgroundTaskStore.forSession(root, "bgcrash");
    const rec = store.create({
      id: "task-nowake-1",
      kind: "dynamic",
      workerId: "w-nowake",
      workerName: "manual",
      workerSessionId: "bgcrash-w-nowake",
      task: "started from code",
      wake: false,
    });
    expect(store.listActive().map((r) => r.id)).toEqual([rec.id]);

    const agent = new Agent({
      model: "groq/test-model",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "bgcrash",
      persist: { dir: root },
      dynamicSubagents: { enabled: true, model: "groq/test-model" },
      fetch: (async () => reply({}, "unused")) as unknown as typeof fetch,
    });
    try {
      await agent.waitForIdle();
      const after = BackgroundTaskStore.forSession(root, "bgcrash");
      expect(after.listActive()).toHaveLength(0);
      const updated = after.get(rec.id)!;
      expect(updated.status).toBe("failed");
      expect(updated.error).toContain("Interrupted by restart");
    } finally {
      agent.close();
    }
  });
});
