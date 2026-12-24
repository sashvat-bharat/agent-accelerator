import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, telemetryBus, ValidationError } from "../src/index.ts";
import { sessionDirFor } from "../src/session/store.ts";
import { lastProviderFor, providerStateKey } from "../src/providers.ts";
import { getScheduler, resetSchedulers } from "../src/scheduler/scheduler.ts";
import { resetTelemetryFile } from "../src/telemetry-file.ts";

// agent.close() lets go of everything an agent holds (lock, workers, provider state, telemetry folder, scheduler
// entry), after saving its session one last time; a closed agent starts nothing.
const roots: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "accel-close-"));
  roots.push(d);
  return d;
};
afterEach(() => {
  resetSchedulers();
  resetTelemetryFile();
  while (roots.length) fs.rmSync(roots.pop() as string, { recursive: true, force: true });
});
const settle = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise<never>(() => {});
const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const textReply = (text: string) => json({ id: "r", choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], usage });
const lastUser = (body: any): string => [...body.messages].reverse().find((m: any) => m.role === "user")?.content;
const mk = (handler: (body: any) => Promise<Response> | Response, extra: Record<string, unknown> = {}) =>
  new Agent({
    model: "groq/test-model",
    apiKey: "k",
    baseUrl: "https://example.test/v1",
    fetch: (async (_url: string, init: RequestInit) => handler(JSON.parse(String(init.body)))) as unknown as typeof fetch,
    ...extra,
  });
// The error a call throws or rejects with (a sync throw is caught too; never awaits a bun matcher on an Agent promise).
const failureOf = async (call: () => unknown): Promise<unknown> => {
  try {
    await call();
    return undefined;
  } catch (err) {
    return err;
  }
};
// Every `.lock` file under a folder.
const locksUnder = (dir: string): string[] =>
  fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => path.basename(f) === ".lock") : [];

describe("agent.close()", () => {
  it("refuses new work afterwards, and a second close() does nothing", async () => {
    const agent = mk(async () => textReply("x"), { dynamicSubagents: { model: "groq/w" } });
    expect(agent.isClosed).toBe(false);
    agent.close();
    expect(agent.isClosed).toBe(true);
    const calls: Array<() => unknown> = [
      () => agent.run("x"),
      () => agent.stream("x"),
      () => agent.steer("x"),
      () => agent.queue("x"),
      () => agent.interrupt("x"),
      () => agent.ask("x"),
      () => agent.resume(),
      () => agent.importSession({ sessionId: "other", messages: [] } as never),
      () => agent.workers.spawn({ name: "w", role: "r", instructions: "i", task: "t" }),
    ];
    for (const call of calls) expect(await failureOf(call)).toBeInstanceOf(ValidationError);
    expect(() => agent.close()).not.toThrow();
  });

  it("aborts a run still active and rejects waiting prompts; the session stays saved as it was, so a new agent resumes it", async () => {
    const root = tmp();
    // A request that never answers, but stops on abort as a real fetch does.
    const hanging = (async (_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)))) as unknown as typeof fetch;
    const first = mk(() => never(), { persist: { dir: root }, sessionId: "s1", resume: "explicit", fetch: hanging });
    const run = failureOf(() => first.run("busy"));
    await settle();
    const steered = failureOf(() => first.steer("steer text"));
    const queued = failureOf(() => first.queue("queued text"));
    const streamed = failureOf(() => first.stream("streamed steer", { enqueue: "steer" }).result());
    await settle();
    first.close();
    // Still settling the aborted run, the agent takes nothing new (it would run after it otherwise).
    for (const call of [() => first.run("late"), () => first.steer("late"), () => first.queue("late"), () => first.stream("late")])
      expect(await failureOf(call)).toBeInstanceOf(ValidationError);
    for (const p of [run, steered, queued, streamed]) expect(((await p) as Error).name).toBe("AbortError");
    await settle();
    expect(first.isBusy).toBe(false);
    const seen: string[] = [];
    const again = mk(async (body) => (seen.push(lastUser(body)), textReply("ok")), { persist: { dir: root }, sessionId: "s1", resume: "explicit" });
    // Nothing was written after close(): the run is still open, and the prompts still wait.
    expect(again.interrupted().map((r) => [r.prompt, r.waiting ?? false])).toEqual([
      ["busy", false],
      ["steer text", true],
      ["streamed steer", true],
      ["queued text", true],
    ]);
    // Closing an agent that still holds them lets them go in memory only: the saved session keeps them.
    const peek = mk(async () => textReply("x"), { persist: { dir: root }, sessionId: "s1", resume: "explicit" });
    expect(peek.pendingCount).toBe(3);
    peek.close();
    expect(peek.pendingCount).toBe(0);
    await again.resume();
    await settle();
    expect(seen).toEqual(["busy", "steer text", "streamed steer", "queued text"]);
  });

  it("forgets the provider state of its sessions: a new agent on the same id starts clean", async () => {
    const reply = {
      id: "v1_a",
      object: "interaction",
      model: "gemini-3.5-flash-lite",
      status: "completed",
      steps: [{ type: "model_output", content: [{ type: "text", text: "Hi" }] }],
      usage: { total_tokens: 3, total_input_tokens: 2, total_output_tokens: 1 },
    };
    const fetch = (async () => json(reply)) as unknown as typeof globalThis.fetch;
    const google = () => new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", fetch, sessionId: "g1" });
    const codes: string[] = [];
    const off = telemetryBus.onEvent((e) => codes.push(e.code));
    try {
      const a = google();
      await a.run("one");
      await a.run("in a named session", { sessionId: "n1" });
      const state = () => ["g1", "n1"].map((id) => lastProviderFor(providerStateKey(id, a.stateOwner)));
      expect(state()).toEqual(["google", "google"]);
      a.close();
      expect(state()).toEqual([undefined, undefined]); // routing, named sessions too
      await google().run("two");
      expect(codes).not.toContain("interaction_history_shrink"); // the old agent's Google totals are gone too
    } finally {
      off();
    }
  });

  it("stops writing telemetry into its session folder", () => {
    const home = tmp();
    const agent = mk(async () => textReply("x"), { home, sessionId: "t1", persist: {}, telemetry: { persist: true } });
    const emit = (code: string) => telemetryBus.emit({ code, message: code, data: { sessionId: "t1" } });
    const own = path.join(sessionDirFor(path.join(home, "sessions"), "t1"), "telemetry.ndjson");
    const codesIn = (file: string): string[] =>
      fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l).code) : [];
    emit("before.close");
    agent.close();
    emit("after.close");
    expect(codesIn(own)).toEqual(["before.close"]);
    const daily = fs.readdirSync(path.join(home, "telemetry")).flatMap((f) => codesIn(path.join(home, "telemetry", f)));
    expect(daily).toEqual(["after.close"]);
  });

  it("gives up its scheduled-action registration", () => {
    const home = tmp();
    const agent = mk(async () => textReply("x"), { home, name: "planner", dynamicSubagents: { model: "groq/w", allowScheduledActions: true } });
    expect(getScheduler(agent.home).agents.get("planner")?.deref()).toBe(agent);
    agent.close();
    expect(getScheduler(agent.home).agents.has("planner")).toBe(false);
  });

  it("closes its open workers: their folders are unlocked, and the usage report still counts them", async () => {
    const root = tmp();
    const parent = mk(async (body) => textReply(`echo:${lastUser(body)}`), {
      persist: { dir: root },
      sessionId: "p1",
      dynamicSubagents: { model: "groq/w", maxSpawn: 4 },
    });
    const one = await parent.workers.spawn({ name: "one", role: "r", instructions: "i", task: "t" });
    await parent.workers.waitAll();
    const dir = sessionDirFor(root, "p1");
    expect(locksUnder(path.join(dir, "workers"))).toHaveLength(1);
    const before = parent.usageReport().total;
    parent.close();
    expect(locksUnder(dir)).toEqual([]); // the parent's lock and its worker's
    expect(parent.usageReport().total).toEqual(before);
    expect(String(await failureOf(() => parent.workers.message(one.id, "again")))).toContain("closed");
  });

  it("workers.close(id) and importSession into another session unlock the worker folders too", async () => {
    const root = tmp();
    const parent = mk(async (body) => textReply(`echo:${lastUser(body)}`), {
      persist: { dir: root },
      sessionId: "p1",
      dynamicSubagents: { model: "groq/w", maxSpawn: 4 },
    });
    const workers = path.join(sessionDirFor(root, "p1"), "workers");
    const one = await parent.workers.spawn({ name: "one", role: "r", instructions: "i", task: "t" });
    await parent.workers.spawn({ name: "two", role: "r", instructions: "i", task: "t" });
    await parent.workers.waitAll();
    expect(locksUnder(workers)).toHaveLength(2);
    parent.workers.close(one.id);
    expect(locksUnder(workers)).toHaveLength(1);
    parent.importSession({ sessionId: "p2", messages: [] } as never);
    expect(locksUnder(workers)).toEqual([]);
  });
});
