import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentResponse, type WorkTimingTrace } from "../src/index.ts";
import { loadSessionDir, sessionDirFor } from "../src/session/store.ts";
import { sseFrame } from "./helpers.ts";

const roots: string[] = [];
const children: Array<{ kill: (signal?: NodeJS.Signals | number) => void }> = [];
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGKILL");
    } catch {
      // why: the child already exited, which is what the test wanted anyway.
    }
  }
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const repo = path.resolve(import.meta.dir, "..");
const srcIndex = path.resolve(import.meta.dir, "../src/index.ts");
const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 };
const SESSION = "wrestart";

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-work-restart-"));
  roots.push(dir);
  return dir;
}

function must<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error("expected a value");
  return value;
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

// Runs `body` in a child process that prints "ready" when it has reached the point to crash at, then kills it with SIGKILL.
async function crashChild(body: string, env: Record<string, string>): Promise<void> {
  const code = `import { Agent, setConfigs } from ${JSON.stringify(srcIndex)};\nsetConfigs({ values: { catalog_refresh: "off" } });\nsetInterval(() => {}, 1000);\n${body}`;
  const child = Bun.spawn(["bun", "-e", code], { cwd: repo, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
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
}

// The child's provider: the main model starts one worker and acknowledges it; `onWorker` and `onWake` say what the worker request and the wake request do ("hang" = never answer and say "ready" 60 ms later; "slow" = answer after 400 ms, when the acknowledgement run is over).
function childScript(onWorker: "hang" | "slow", onWake: "hang" | "answer"): string {
  const hang = `setTimeout(() => console.log("ready"), 60); return new Promise(() => {});`;
  return `
const sse = (o) => "data: " + JSON.stringify(o) + "\\n\\n";
const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 };
const ok = (body, text) => body.stream
  ? new Response(sse({ id: "r", choices: [{ delta: { content: text } }] }) + sse({ id: "r", choices: [{ delta: {}, finish_reason: "stop" }], usage }) + "data: [DONE]\\n\\n", { status: 200, headers: { "content-type": "text/event-stream" } })
  : new Response(JSON.stringify({ id: "r", choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], usage }), { status: 200, headers: { "content-type": "application/json" } });
const fetchImpl = async (_u, init) => {
  const body = JSON.parse(String(init.body));
  const sys = String(body.messages?.[0]?.content ?? "");
  const msgs = body.messages ?? [];
  const lastUser = String([...msgs].reverse().find((m) => m.role === "user")?.content ?? "");
  if (sys.includes("Research deeply.")) { ${onWorker === "hang" ? hang : `await new Promise((r) => setTimeout(r, 400)); return ok(body, "deep findings");`} }
  if (lastUser.includes("[worker ")) { ${onWake === "hang" ? hang : `return ok(body, "Delivered");`} }
  if (msgs.some((m) => m.role === "tool")) return ok(body, "Started researcher.");
  return new Response(JSON.stringify({
    id: "r",
    choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "subagents", arguments: JSON.stringify({ command: "spawn", name: "researcher", instructions: "Research deeply.", task: "do deep research" }) } }] } }],
    usage,
  }), { status: 200, headers: { "content-type": "application/json" } });
};
const agent = new Agent({
  model: "groq/test-model", apiKey: "k", baseUrl: "https://example.test/v1", sessionId: ${JSON.stringify(SESSION)},
  persist: { dir: process.env.ROOT }, fetch: fetchImpl, dynamicSubagents: { enabled: true, model: "groq/test-model" },
});
await agent.run("delegate");`;
}

// The provider after the restart: the worker finds things, the main model writes the answer.
const restartFetch = (async (_u: string, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
  const msgs = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
  if (String(msgs[0]?.content ?? "").includes("Research deeply.")) return reply(body, "deep findings");
  return reply(body, "Delivered: deep findings");
}) as unknown as typeof fetch;

function newAgent(root: string, wakes: Promise<AgentResponse>[] = []): Agent {
  return new Agent({
    model: "groq/test-model",
    apiKey: "k",
    baseUrl: "https://example.test/v1",
    sessionId: SESSION,
    persist: { dir: root },
    dynamicSubagents: { enabled: true, model: "groq/test-model" },
    fetch: restartFetch,
    onWake: (stream) => {
      const result = stream.result();
      result.catch(() => {}); // a failing wake run is not what these tests look at
      wakes.push(result);
    },
  });
}

const saved = (root: string) => must(loadSessionDir(sessionDirFor(root, SESSION))).session;

describe("the work span across a crash and restart", () => {
  it("a task whose sub-agent was cut off by a crash goes on after the restart and ends on the final answer", async () => {
    const root = tmp();
    await crashChild(childScript("hang", "answer"), { ROOT: root });
    const before = saved(root);
    const ack = must(before.runs?.[0]);
    const openWork = must(ack.timing?.work);
    expect(openWork.endedAt).toBeUndefined(); // the acknowledgement run ended while the sub-agent still worked
    expect(openWork.id).toBe(ack.id);

    await sleep(300); // the program is down
    const wakes: Promise<AgentResponse>[] = [];
    const agent = newAgent(root, wakes);
    try {
      await agent.waitForIdle();
      expect(wakes).toHaveLength(1);
      const work = must(must((await must(wakes[0])).timing).work);
      expect(work.id).toBe(ack.id); // the same task as before the crash
      expect(work.startedAt).toBe(ack.at); // from the first prompt, not from the restart
      expect(work.runs).toBe(2);
      expect(work.endedAt).toBeDefined();
      expect(must(work.durationMs)).toBeGreaterThanOrEqual(300); // the downtime counts
      expect(agent.timings()[0]?.work).toEqual(work);
    } finally {
      agent.close();
    }
    // The final figure of the earlier run reached the disk too.
    const after = saved(root);
    expect(after.runs?.[0]?.timing?.work).toEqual(after.runs?.[1]?.timing?.work);
    expect(after.runs?.[0]?.timing?.work?.endedAt).toBeDefined();
  }, 30_000);

  it("a wake turn cut off by a crash is finished inside the same task", async () => {
    const root = tmp();
    await crashChild(childScript("slow", "hang"), { ROOT: root });
    const before = saved(root);
    expect(before.runs).toHaveLength(2);
    expect(before.runs?.[1]?.end).toBeUndefined(); // the answer was being written
    const ackId = must(before.runs?.[0]).id;

    const agent = newAgent(root);
    try {
      await agent.waitForIdle();
      const timings = agent.timings();
      expect(timings).toHaveLength(2);
      const work = must(timings[1]?.work);
      expect(work.id).toBe(ackId);
      expect(work.runs).toBe(2);
      expect(work.endedAt).toBeDefined();
      expect(timings[0]?.work).toEqual(work);
    } finally {
      agent.close();
    }
  }, 30_000);

  it("work that nothing can continue after a crash ended where it last was", async () => {
    const root = tmp();
    await crashChild(childScript("hang", "answer"), { ROOT: root });
    const ack = must(saved(root).runs?.[0]);
    expect(must(ack.timing?.work).endedAt).toBeUndefined();
    // The saved record of the sub-agent is gone: nothing is left that could report back.
    fs.rmSync(path.join(sessionDirFor(root, SESSION), "background"), { recursive: true, force: true });

    await sleep(200);
    const agent = newAgent(root);
    try {
      const old = must(agent.timings()[0]?.work);
      expect(old.endedAt).toBe(must(ack.timing).endedAt); // the end of the acknowledgement run, not "now"
      expect(old.durationMs).toBe(must(ack.timing).endedAt - ack.at);
      expect(old.runs).toBe(1);
      const res = await agent.run("hello again");
      const fresh = must(must(res.timing).work);
      expect(fresh.id).not.toBe(old.id);
      expect(fresh.runs).toBe(1);
    } finally {
      agent.close();
    }
  }, 30_000);
});

describe("restarting in explicit mode", () => {
  it("keeps the work open until resume(), and a settle check in between does not end it", async () => {
    const root = tmp();
    await crashChild(childScript("slow", "hang"), { ROOT: root });
    const ackId = must(saved(root).runs?.[0]).id;
    const agent = new Agent({
      model: "groq/test-model",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: SESSION,
      persist: { dir: root },
      dynamicSubagents: { enabled: true, model: "groq/test-model" },
      fetch: restartFetch,
      resume: "explicit",
    });
    try {
      expect(must(agent.timings()[0]?.work).endedAt).toBeUndefined(); // the cut-off answer still waits for resume()
      (agent as unknown as { settleIdleWork(): void }).settleIdleWork(); // something that looks like idleness meanwhile
      expect(must(agent.timings()[0]?.work).endedAt).toBeUndefined();
      expect(agent.interrupted()).toHaveLength(1);
      await agent.resume();
      await agent.waitForIdle();
      const work = must(agent.timings()[1]?.work);
      expect(work.id).toBe(ackId);
      expect(work.runs).toBe(2);
      expect(work.endedAt).toBeDefined();
      expect(agent.timings()[0]?.work).toEqual(work);
    } finally {
      agent.close();
    }
  }, 30_000);
});

// Delegates one task to a sub-agent that answers when its gate opens, lets it answer, and returns the agent (not closed).
async function delegateAndAnswer(root: string): Promise<Agent> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetchMock = (async (_u: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const msgs = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
    const lastUser = String([...msgs].reverse().find((m) => m.role === "user")?.content ?? "");
    if (String(msgs[0]?.content ?? "").includes("Research deeply.")) {
      await gate;
      return reply(body, "deep findings");
    }
    if (lastUser.includes("[worker ")) return reply(body, "Delivered");
    if (msgs[msgs.length - 1]?.role === "tool") return reply(body, "Started researcher.");
    return new Response(
      JSON.stringify({
        id: "r",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "c1", type: "function", function: { name: "subagents", arguments: JSON.stringify({ command: "spawn", name: "researcher", instructions: "Research deeply.", task: "do it" }) } },
              ],
            },
          },
        ],
        usage,
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as unknown as typeof fetch;
  const agent = new Agent({
    model: "groq/test-model",
    apiKey: "k",
    baseUrl: "https://example.test/v1",
    sessionId: SESSION,
    persist: { dir: root },
    dynamicSubagents: { enabled: true, model: "groq/test-model" },
    fetch: fetchMock,
  });
  await agent.run("delegate");
  release();
  await agent.waitForIdle();
  return agent;
}

const journalLines = (root: string) =>
  fs
    .readFileSync(path.join(sessionDirFor(root, SESSION), "journal.ndjson"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { t: string; id?: string; w?: WorkTimingTrace });

describe("the work of an earlier run reaches the journal", () => {
  it("a later change of an earlier run's work is a journal line, and is replayed", async () => {
    const root = tmp();
    const agent = await delegateAndAnswer(root);
    agent.close();
    const records = journalLines(root).filter((r) => r.t === "work");
    expect(records).toHaveLength(1); // only the earlier run: the later run's end line already holds its figure
    expect(must(records[0]?.w).endedAt).toBeDefined();
    const runs = saved(root).runs ?? [];
    expect(runs[0]?.timing?.work).toEqual(records[0]?.w);
    expect(runs[1]?.timing?.work).toEqual(records[0]?.w);
  }, 30_000);

  it("once the journal is folded into a snapshot, nothing is written twice", async () => {
    const root = tmp();
    const agent = await delegateAndAnswer(root);
    try {
      expect(journalLines(root).filter((r) => r.t === "work")).toHaveLength(1);
      agent.importSession(agent.exportSession()); // replaces the history: the next save is a snapshot with a fresh journal
      agent.persistNow();
      agent.flushPersist();
      agent.persistNow(); // and a save after the snapshot must not write the earlier runs' work again
      agent.flushPersist();
      expect(journalLines(root).filter((r) => r.t === "work")).toHaveLength(0);
      expect(saved(root).runs?.[0]?.timing?.work?.endedAt).toBeDefined(); // the snapshot holds it
    } finally {
      agent.close();
    }
  }, 30_000);
});
