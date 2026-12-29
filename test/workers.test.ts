import { describe, it, expect, afterEach, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { Agent, tool, ValidationError, ConfigError, createGenericModelSpec } from "../src/index.ts";
import { sessionDirFor } from "../src/session/store.ts";
import { BackgroundTaskStore } from "../src/session/background.ts";
import { buildDynamicWorkerConfig, buildSubAgentConfig } from "../src/agent/worker.ts";
import { reserveSpawn } from "../src/agent/delegation.ts";
import { executeToolCalls } from "../src/tools/executor.ts";
import { sseFrame } from "./helpers.ts";

const roots: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "accel-workers-"));
  roots.push(d);
  return d;
};
afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
// Removes the notes that the workers' runs ended, as a crash right after a worker saved its answer leaves its folder.
const loseRunEnds = (root: string): void => {
  const workers = path.join(sessionDirFor(root, "p1"), "workers");
  for (const d of fs.readdirSync(workers)) {
    const f = path.join(workers, d, "journal.ndjson");
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").split("\n").filter((l) => !l.startsWith('{"t":"end"')).join("\n"));
  }
};

const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
// The same text as a streamed or a plain reply, whichever the request asks for.
const reply = (text: string, body: any): Response =>
  body.stream
    ? new Response(
        sseFrame({ id: "r", choices: [{ delta: { content: text } }] }) + sseFrame({ id: "r", choices: [{ delta: {}, finish_reason: "stop" }], usage }) + "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } }
      )
    : new Response(JSON.stringify({ id: "r", choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], usage }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
const lastUser = (body: any): string => [...body.messages].reverse().find((m: any) => m.role === "user")?.content;
const users = (body: any): string[] => body.messages.filter((m: any) => m.role === "user").map((m: any) => m.content);

type Handler = (body: any, init: RequestInit) => Promise<Response> | Response;
// A parent whose workers (model "w") and its own runs (model "p") both go to `handler`; `root` undefined = nothing is saved.
const mk = (root: string | undefined, handler: Handler, extra: Record<string, unknown> = {}) =>
  new Agent({
    model: "groq/p",
    apiKey: "k",
    baseUrl: "https://example.test/v1",
    sessionId: "p1",
    instructions: "PARENT RULES",
    ...(root ? { persist: { dir: root } } : {}),
    fetch: (async (_url: string, init: RequestInit) => handler(JSON.parse(String(init.body)), init)) as unknown as typeof fetch,
    dynamicSubagents: { model: "groq/w", maxSpawn: 4, tools: { lookup: tool({ description: "d", input: z.object({}), execute: () => "x" }) } },
    ...extra,
  });
const echo: Handler = (body) => reply(`echo:${lastUser(body)}`, body);
const spec = { name: "Researcher", role: "analyst", instructions: "You are R.", task: "find x" };

describe("worker registry: spawn, message, close, list", () => {
  it("a worker's saved session over the parent's persist.loadLimits is refused, not loaded", async () => {
    const root = tmp();
    const first = mk(root, echo);
    const launch = await first.workers.spawn(spec); // the worker's session: the task and its answer
    const r = await first.workers.wait(launch.id);
    first.close();
    const seen: any[] = [];
    const again = mk(root, (body, init) => (seen.push(body), echo(body, init)), { persist: { dir: root, loadLimits: { maxMessages: 1 } } });
    const refused = await again.workers.message(r.id, "more").then(
      () => undefined,
      (e: Error) => e
    );
    expect(refused?.name).toBe("SessionLoadError"); // its snapshot holds 1 message, the journal adds the answer
    expect(seen).toEqual([]); // the worker never ran
  });

  it("runs a worker with its own instructions and saves it under the parent's session folder", async () => {
    const root = tmp();
    const seen: any[] = [];
    const parent = mk(root, (body, init) => (seen.push(body), echo(body, init)));
    const launch = await parent.workers.spawn(spec);
    expect(launch.status).toBe("running");
    expect(launch.id).toMatch(/^researcher-[0-9a-f]{8}$/);
    const r = await parent.workers.wait(launch.id);
    expect(r.error).toBeUndefined();
    expect(r.text).toBe("echo:find x");
    expect(r.id).toBe(launch.id);
    expect(seen[0].model).toBe("w");
    expect(seen[0].messages[0].content).toContain("You are R.");
    expect(JSON.stringify(seen[0])).not.toContain("PARENT RULES");
    expect(r.metadata.usage.totalTokens).toBe(4);
    expect(parent.track(r.metadata.trackingId!)?.status).toBe("done");

    expect(parent.workers.list()).toEqual([{ id: r.id, name: "Researcher", role: "analyst", tools: [], busy: false }]);
    const folder = path.join(sessionDirFor(root, "p1"), "workers");
    const [dir] = fs.readdirSync(folder).filter((f) => fs.statSync(path.join(folder, f)).isDirectory());
    expect(fs.existsSync(path.join(folder, dir!, "worker.json"))).toBe(true);
    expect(fs.existsSync(path.join(folder, dir!, "session.json"))).toBe(true);
  });

  it("remembers the conversation across messages, also without any persistence", async () => {
    for (const root of [tmp(), undefined]) {
      const seen: any[] = [];
      const parent = mk(root, (body, init) => (seen.push(body), echo(body, init)));
      const first = await parent.workers.spawn(spec);
      await parent.workers.wait(first.id);
      await parent.workers.message(first.id, "and y?");
      const second = await parent.workers.wait(first.id);
      expect(second.text).toBe("echo:and y?");
      expect(users(seen[1])).toEqual(["find x", "and y?"]);
      expect(seen[1].messages.some((m: any) => m.role === "assistant" && m.content === "echo:find x")).toBe(true);
    }
  });

  it("always starts workers with a blank conversation containing only their task", async () => {
    const seen: any[] = [];
    const parent = mk(tmp(), (body) => (seen.push(body), reply(body.model === "p" ? "hi there" : "ok", body)));
    await parent.run("hello");

    await parent.workers.spawn({ ...spec, name: "blank" });
    await parent.workers.waitAll();
    expect(users(seen.at(-1))).toEqual(["find x"]);
    expect(seen.at(-1).messages.some((m: any) => m.content === "hi there")).toBe(false);
  });

  it("closes a worker: it leaves the list, cannot be messaged, and stays on disk", async () => {
    const root = tmp();
    const parent = mk(root, echo);
    const a = await parent.workers.spawn({ ...spec, name: "a" });
    const b = await parent.workers.spawn({ ...spec, name: "b" });
    await parent.workers.waitAll();
    expect(parent.workers.close(a.id).id).toBe(a.id);
    expect(parent.workers.list().map((w) => w.id)).toEqual([b.id]);
    await expect(parent.workers.message(a.id, "hi")).rejects.toThrow("is closed");
    await expect(parent.workers.message("nope-123", "hi")).rejects.toThrow(ValidationError);
    const folder = path.join(sessionDirFor(root, "p1"), "workers");
    expect(fs.readdirSync(folder).filter((f) => fs.statSync(path.join(folder, f)).isDirectory())).toHaveLength(2);
  });

  it("rebuilds workers after a restart, with their history, and keeps closed ones closed", async () => {
    const root = tmp();
    const before = mk(root, echo);
    const a = await before.workers.spawn({ ...spec, name: "a" });
    const b = await before.workers.spawn({ ...spec, name: "b" });
    await before.workers.waitAll();
    before.workers.close(b.id);

    const seen: any[] = [];
    const after = mk(root, (body, init) => (seen.push(body), echo(body, init)));
    expect(after.workers.list().map((w) => w.id)).toEqual([a.id]);
    await after.workers.message(a.id, "again");
    const again = await after.workers.wait(a.id);
    expect(again.text).toBe("echo:again");
    expect(users(seen[0])).toEqual(["find x", "again"]);
    await expect(after.workers.message(b.id, "x")).rejects.toThrow("is closed");
  });

  it("aborting a worker call closes the worker's own provider request and leaves the worker open", async () => {
    const seen: AbortSignal[] = [];
    const parent = mk(undefined, (_body, init) => {
      const signal = init.signal as AbortSignal;
      seen.push(signal);
      return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true })); // the model never answers
    });
    const ctl = new AbortController();
    const launch = await parent.workers.spawn(spec, { signal: ctl.signal });
    await settle(30);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.aborted).toBe(false);
    ctl.abort();
    const r = await parent.workers.wait(launch.id);
    expect(r.error).toBeTruthy(); // reported as a failed reply, never thrown
    expect(seen[0]!.aborted).toBe(true); // the worker's request to the provider was cancelled, not just ignored
    expect(parent.workers.list()).toHaveLength(1);
    expect(parent.workers.list()[0]!.busy).toBe(false);
  });

  it("checks a request before it spends anything: tools, open-worker limit, busy worker", async () => {
    const parent = mk(tmp(), echo, { dynamicSubagents: { model: "groq/w", maxSpawn: 1, tools: { lookup: tool({ description: "d", input: z.object({}), execute: () => "x" }) } } });
    await expect(parent.workers.spawn({ ...spec, tools: ["nope"] })).rejects.toThrow('unknown worker tool(s) "nope"; the pool is [lookup]');
    await expect(parent.workers.spawn({ ...spec, task: "  " })).rejects.toThrow("task: required");
    const okLaunch = await parent.workers.spawn({ ...spec, tools: ["lookup"] });
    const ok = await parent.workers.wait(okLaunch.id);
    expect(parent.workers.list()[0]!.tools).toEqual(["lookup"]);
    await expect(parent.workers.spawn({ ...spec, name: "second" })).rejects.toThrow("Too many open workers (1");

    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const busyParent = mk(undefined, async (body) => (await hold, reply("done", body)));
    const launch = await busyParent.workers.spawn(spec);
    await settle();
    const [w] = busyParent.workers.list();
    expect(w!.busy).toBe(true);
    await expect(busyParent.workers.message(w!.id, "more")).rejects.toThrow("is busy");
    expect(() => busyParent.workers.close(w!.id)).toThrow("is busy");
    release();
    expect((await busyParent.workers.wait(launch.id)).text).toBe("done");
    expect(ok.error).toBeUndefined();
  });

  it("reports a failing worker as a reply with an error, and the worker stays usable", async () => {
    let fail = true;
    const parent = mk(tmp(), (body) => (fail ? new Response('{"error":{"message":"bad key"}}', { status: 401 }) : reply("fine", body)));
    const launch = await parent.workers.spawn(spec);
    const first = await parent.workers.wait(launch.id);
    expect(first.error).toContain("bad key");
    expect(first.metadata.isError).toBe(true);
    fail = false;
    await parent.workers.message(first.id, "retry");
    expect((await parent.workers.wait(first.id)).text).toBe("fine");
  });

  it("aborts a running worker with the signal and keeps it open", async () => {
    let started!: () => void;
    const requested = new Promise<void>((r) => (started = r));
    const parent = mk(tmp(), (body, init) => {
      if (lastUser(body) !== "slow") return reply("quick", body);
      started();
      return new Promise<Response>((_, reject) => {
        const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (init.signal!.aborted) abort();
        else init.signal!.addEventListener("abort", abort);
      });
    });
    const ctrl = new AbortController();
    const launch = await parent.workers.spawn({ ...spec, task: "slow" }, { signal: ctrl.signal });
    await requested;
    ctrl.abort();
    const r = await parent.workers.wait(launch.id);
    expect(r.error).toBeDefined();
    expect(parent.workers.list()).toHaveLength(1);
    await parent.workers.message(r.id, "fast");
    expect((await parent.workers.wait(r.id)).text).toBe("quick");
  });
});

describe("worker registry: maxTotalSubagents", () => {
  it("does not count a spawn whose worker could not be made", async () => {
    const parent = mk(undefined, echo, { budget: { maxTotalSubagents: 1 } });
    const build = spyOn(Object.getPrototypeOf(parent.workers), "build").mockImplementationOnce(async () => {
      throw new Error("no worker today");
    });
    try {
      const failed = await parent.workers.spawn(spec).then(() => "spawned", (e: Error) => e.message);
      expect(failed).toBe("no worker today");
      const launch = await parent.workers.spawn(spec);
      expect((await parent.workers.wait(launch.id)).text).toBe("echo:find x");
    } finally {
      build.mockRestore();
    }
  });

  it("does not count a spawn refused for another budget", async () => {
    const parent = mk(undefined, echo, { budget: { maxTotalSubagents: 2, maxTotalTokens: 10 } });
    const state = reserveSpawn(parent, 0); // the parent's budget counters
    state.totalTokens = 20;
    const refused = await parent.workers.spawn(spec).then(() => undefined, (e: Error) => e);
    expect(refused?.name).toBe("BudgetExceededError");
    expect(state.spawned).toBe(0);
  });
});

describe("worker registry: exactly once across a crash", () => {
  it("a replayed spawn finds its worker and returns the saved answer without running it again", async () => {
    const root = tmp();
    let requests = 0;
    const handler: Handler = (body) => (requests++, reply("answer", body));
    const p1 = mk(root, handler);
    const first = await p1.workers.spawn(spec, { callId: "call_1" });
    await p1.workers.wait(first.id);
    const p2 = mk(root, handler);
    const replay = await p2.workers.spawn(spec, { callId: "call_1" });
    expect(replay.id).toBe(first.id);
    expect(replay.status).toBe("completed");
    expect(replay.text).toBe("answer");
    expect(requests).toBe(1);
    expect(mk(root, handler).workers.list()).toHaveLength(1);
    // A different call, even with the same name and task, is a new worker.
    const p3 = mk(root, handler);
    const other = await p3.workers.spawn(spec, { callId: "call_2" });
    await p3.workers.wait(other.id);
    expect(other.id).not.toBe(first.id);
    expect(requests).toBe(2);
  });

  it("a replayed spawn whose worker was cut off continues that run instead of sending the task twice", async () => {
    const root = tmp();
    const hang = mk(root, () => new Promise<Response>(() => {}));
    void hang.workers.spawn(spec, { callId: "call_1" }); // the process "dies" here: the request never answers
    await settle(60);

    const seen: any[] = [];
    const restarted = mk(root, (body) => (seen.push(body), reply("finished", body)));
    const launch = await restarted.workers.spawn(spec, { callId: "call_1" });
    const r = await restarted.workers.wait(launch.id);
    expect(r.text).toBe("finished");
    expect(r.error).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(users(seen[0])).toEqual(["find x"]); // one task message, not two
    expect(restarted.workers.list()).toHaveLength(1);
  });

  it("a replayed spawn whose worker answered just before the crash returns that answer, not an error", async () => {
    const root = tmp();
    let requests = 0;
    const handler: Handler = (body) => (requests++, reply("answer", body));
    const p1 = mk(root, handler);
    const first = await p1.workers.spawn(spec, { callId: "call_1" });
    await p1.workers.wait(first.id);
    loseRunEnds(root); // the answer was saved, the note that the run ended was not
    const replay = await mk(root, handler).workers.spawn(spec, { callId: "call_1" });
    expect([replay.id, replay.text, replay.error]).toEqual([first.id, "answer", undefined]);
    expect(requests).toBe(1);
  });

  it("a replayed spawn whose worker a tool stopped gives the same reply, with or without the run's end saved", async () => {
    const root = tmp();
    let requests = 0;
    const halt = tool({ description: "d", input: z.object({}), execute: (_i, c) => c.stop("enough") });
    const handler: Handler = () => (requests++, json({ id: "r", choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: "halting", tool_calls: [{ id: "h1", type: "function", function: { name: "halt", arguments: "{}" } }] } }], usage }));
    const extra = { dynamicSubagents: { model: "groq/w", maxSpawn: 4, tools: { halt } } };
    const stopped = { ...spec, tools: ["halt"] };
    const p1 = mk(root, handler, extra);
    const firstLaunch = await p1.workers.spawn(stopped, { callId: "call_1" });
    const first = await p1.workers.wait(firstLaunch.id);
    expect([first.text, first.error]).toEqual(["halting", undefined]);
    expect((await mk(root, handler, extra).workers.spawn(stopped, { callId: "call_1" })).text).toBe("halting");
    loseRunEnds(root);
    const replay = await mk(root, handler, extra).workers.spawn(stopped, { callId: "call_1" });
    expect([replay.text, replay.error, replay.metadata?.finishReason]).toEqual(["halting", undefined, "stopped"]);
    expect(requests).toBe(1);
  });

  it("a replayed message whose run failed is an error again, never the worker's earlier answer", async () => {
    const root = tmp();
    const handler: Handler = (body) =>
      lastUser(body) === "break" ? new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 }) : reply("earlier", body);
    const p1 = mk(root, handler);
    const { id } = await p1.workers.spawn(spec);
    await p1.workers.wait(id);
    const p2 = mk(root, handler);
    await p2.workers.message(id, "break", { callId: "m1" });
    expect((await p2.workers.wait(id)).error).toBeDefined();
    const replay = await mk(root, handler).workers.message(id, "break", { callId: "m1" });
    expect(replay.text).not.toContain("earlier");
    expect(replay.error).toContain("did not finish before the restart (failed)");
  });

  it("a replayed message returns the answer already given, a new message with the same text runs", async () => {
    const root = tmp();
    let requests = 0;
    const handler: Handler = (body) => (requests++, reply(`r${requests}`, body));
    const parent = mk(root, handler);
    const { id } = await parent.workers.spawn(spec);
    await parent.workers.wait(id);
    await parent.workers.message(id, "go", { callId: "m1" });
    expect((await parent.workers.wait(id)).text).toBe("r2");
    expect((await mk(root, handler).workers.message(id, "go", { callId: "m1" })).text).toBe("r2");
    expect(requests).toBe(2);
    await parent.workers.message(id, "go", { callId: "m2" });
    expect((await parent.workers.wait(id)).text).toBe("r3");
    await parent.workers.message(id, "go");
    expect((await parent.workers.wait(id)).text).toBe("r4");
  });
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const toolCalls = (calls: Array<{ id: string; args: Record<string, unknown> }>) =>
  json({
    id: "r",
    choices: [
      {
        finish_reason: "tool_calls",
        message: { role: "assistant", content: null, tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: "subagents", arguments: JSON.stringify(c.args) } })) },
      },
    ],
    usage,
  });
const toolMessages = (body: any): string[] => body.messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
const ctx = { toolCallId: "call_x", log: () => {}, stop: () => { throw new Error("stop"); } } as any;

describe("the subagents tool", () => {
  it("reports a bad request as an error result, with the same text for the model", async () => {
    const parent = mk(undefined, echo);
    const [r] = await executeToolCalls({
      tools: { subagents: parent.tools["subagents"]! },
      toolCalls: [{ id: "c1", name: "subagents", arguments: { command: "spawn", task: "x" } }],
    });
    expect([r?.isError, String(r?.result)]).toEqual([true, `Error: spawn needs "name". Example: {"command":"spawn","name":"researcher","task":"Do the work."}`]);
  });

  it("lets the model spawn a worker asynchronously: immediate background start + background completion", async () => {
    const seen: any[] = [];
    const parent = mk(tmp(), (body) => {
      seen.push(body);
      if (body.model === "w") return reply("worker says hi", body);
      return body.messages.some((m: any) => m.role === "tool") ? reply("all done", body) : toolCalls([{ id: "call_1", args: { command: "spawn", name: "researcher", instructions: "Be brief.", task: "say hi" } }]);
    });
    const res = await parent.run("delegate");
    expect(res.text).toBe("all done");
    const parentSecond = seen.filter((b) => b.model === "p")[1];
    const [result] = toolMessages(parentSecond);
    expect(result).toMatch(/^\[worker researcher-[0-9a-f]{8}\] started in background \(task researcher-[0-9a-f]{8}-[a-z0-9]+\)/);
    await parent.waitForIdle();
    const [settled] = await parent.workers.waitAll();
    expect(settled?.text).toBe("worker says hi");
    expect(parent.usageReport().total.tokens.total).toBe(16); // parent turn 1 + parent turn 2 + worker turn + wake/completion turn
    expect(parent.workers.list()).toHaveLength(1);
  });

  it("answers list, message, steer and close, and turns a bad request into an error line for the model", async () => {
    const parent = mk(tmp(), (body) => reply(body.model === "p" ? "parent answer" : `w:${lastUser(body)}`, body));
    const run = (args: Record<string, unknown>) => parent.tools["subagents"]!.execute(args, ctx) as Promise<unknown>;

    expect(await run({ command: "list" })).toBe("Open workers:\nnone");
    expect(String(await run({ command: "spawn", task: "x" }))).toContain('Error: spawn needs "name"');
    expect(String(await run({ command: "message", id: "ghost-1", task: "x" }))).toContain('Error: No worker with id "ghost-1"');

    await parent.run("first question");
    const spawned = String(await run({ command: "spawn", name: "r", task: "hello", tools: ["lookup"] }));
    const id = /^\[worker (\S+)\] started in background/.exec(spawned)![1]!;
    expect((await parent.workers.wait(id)).text).toBe("w:hello");
    const messaged = String(await run({ command: "message", id, task: "again" }));
    expect(messaged).toMatch(new RegExp(`^\\[worker ${id}\\] started in background`));
    await parent.waitForIdle();
    expect((await parent.workers.wait(id)).text).toBe("w:again");

    const listing = String(await run({ command: "list" }));
    expect(listing).toBe(`Open workers:\n- ${id} (r) tools: lookup`);
    expect(String(await run({ command: "steer", id, task: "idle steer" }))).toContain("not currently running");
    expect(await run({ command: "close", id })).toBe(`Worker ${id} closed.`);
    expect(String(await run({ command: "message", id, task: "x" }))).toContain("is closed");
  });

  it("records a background failure when the worker errors, and keeps the worker open", async () => {
    const parent = mk(undefined, () => new Response('{"error":{"message":"overloaded"}}', { status: 401 }));
    const text = String(await parent.tools["subagents"]!.execute({ command: "spawn", name: "r", task: "x" }, ctx));
    const id = /^\[worker (\S+)\] started in background/.exec(text)![1]!;
    const reply = await parent.workers.wait(id);
    expect(reply.error).toContain("overloaded");
    expect(parent.workers.list()).toHaveLength(1);
  });

  it("enforces the open-worker limit even when the model spawns several workers in one turn", async () => {
    const seen: any[] = [];
    const parent = mk(
      undefined,
      (body) => {
        seen.push(body);
        if (body.model === "w") return reply("ok", body);
        return body.messages.some((m: any) => m.role === "tool")
          ? reply("done", body)
          : toolCalls([
              { id: "call_a", args: { command: "spawn", name: "a", task: "x" } },
              { id: "call_b", args: { command: "spawn", name: "b", task: "x" } },
            ]);
      },
      { dynamicSubagents: { model: "groq/w", maxSpawn: 1 } }
    );
    await parent.run("two helpers please");
    await parent.workers.waitAll();
    const results = toolMessages(seen.filter((b) => b.model === "p")[1]);
    expect(results.filter((r) => r.startsWith("[worker ") && r.includes("started in background"))).toHaveLength(1);
    expect(results.filter((r) => r.startsWith("Error: Too many open workers (1"))).toHaveLength(1);
    expect(parent.workers.list()).toHaveLength(1);
  });
});

// A model turn that calls the `subagents` tool, as a stream or a plain reply, whichever the request asks for.
const toolTurn = (body: any, args: Record<string, unknown>): Response =>
  body.stream
    ? new Response(
        sseFrame({ id: "r", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "subagents", arguments: JSON.stringify(args) } }] } }] }) +
          sseFrame({ id: "r", choices: [{ delta: {}, finish_reason: "tool_calls" }], usage }) +
          "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } }
      )
    : toolCalls([{ id: "call_1", args }]);
const toolNames = (body: any): string[] => (body.tools ?? []).map((t: any) => t.function.name);
const systemText = (body: any): string => body.messages[0].content;
const lastTool = (body: any): string | undefined => toolMessages(body).at(-1);

describe("maxSpawn: open workers are unlimited unless a cap is set", () => {
  it("has no limit by default, and Infinity means the same", async () => {
    const parent = mk(undefined, echo, { dynamicSubagents: { model: "groq/w" } });
    expect(parent.dynamicSubagents?.maxSpawn).toBe(Infinity);
    for (let i = 0; i < 6; i++) expect((await parent.workers.spawn({ ...spec, name: `w${i}` })).error).toBeUndefined();
    expect(parent.workers.list()).toHaveLength(6);
    expect(mk(undefined, echo, { dynamicSubagents: { model: "groq/w", maxSpawn: Infinity } }).dynamicSubagents?.maxSpawn).toBe(Infinity);
  });

  it("a number caps the open workers (below 1 counts as 1), and a non-number is a ConfigError", async () => {
    expect(mk(undefined, echo, { dynamicSubagents: { model: "groq/w", maxSpawn: 3.9 } }).dynamicSubagents?.maxSpawn).toBe(3);
    expect(mk(undefined, echo, { dynamicSubagents: { model: "groq/w", maxSpawn: 0 } }).dynamicSubagents?.maxSpawn).toBe(1);
    for (const bad of ["many", Number.NaN, null]) {
      expect(() => mk(undefined, echo, { dynamicSubagents: { model: "groq/w", maxSpawn: bad } })).toThrow(ConfigError);
    }
    expect(() => mk(undefined, echo, { dynamicSubagents: { model: "groq/w", maxSpawn: "many" } })).toThrow("dynamicSubagents.maxSpawn");
  });

  it("the manual tells the model the truth about the limit", () => {
    const open = mk(undefined, echo, { dynamicSubagents: { model: "groq/w" } }).tools["subagents"]!.description;
    expect(open).toContain("There is no limit on open workers");
    expect(open).not.toContain("at most");
    const capped = mk(undefined, echo, { dynamicSubagents: { model: "groq/w", maxSpawn: 2 } }).tools["subagents"]!.description;
    expect(capped).toContain("at most 2 open workers");
    expect(capped).not.toContain("no limit");
    for (const text of [open, capped]) expect(text).not.toContain("{{");
  });
});

describe("workers that start workers (maxDepth)", () => {
  // Level markers L1, L2, L3 are in each worker's own instructions; L1 and L2 start the next level, L3 is the leaf.
  const chain: Handler = (body) => {
    const level = /L(\d)/.exec(systemText(body))?.[1];
    if (!level) return reply("parent", body);
    if (level === "3") return reply("leaf", body);
    if (lastTool(body) !== undefined) return reply(`L${level} saw: ${lastTool(body)}`, body);
    return toolTurn(body, { command: "spawn", name: `kid${level}`, instructions: `You are L${Number(level) + 1}.`, task: "go" });
  };

  it("lets a worker spawn workers down to maxDepth, and the last level has no subagents tool", async () => {
    const root = tmp();
    const byLevel: Record<string, string[]> = {};
    const parent = mk(
      root,
      (body, init) => {
        const level = /L(\d)/.exec(systemText(body))?.[1];
        if (level) byLevel[level] ??= toolNames(body);
        return chain(body, init);
      },
      { dynamicSubagents: { model: "groq/w", maxDepth: 3 } }
    );
    const launch = await parent.workers.spawn({ name: "top", instructions: "You are L1.", task: "start" });
    await parent.workers.waitAll();
    const r = await parent.workers.wait(launch.id);
    expect(r.error).toBeUndefined();
    expect(r.text).toMatch(/\[worker kid1-[0-9a-f]+\] started in background/);
    expect(byLevel["1"]).toContain("subagents");
    expect(byLevel["2"]).toContain("subagents");
    expect(byLevel["3"] ?? []).not.toContain("subagents"); // depth 3 is the limit: this worker cannot start workers
    // The levels are saved inside each other under the root agent's session folder.
    const l1 = path.join(sessionDirFor(root, "p1"), "workers");
    const dirs = (d: string) => fs.readdirSync(d).filter((f) => fs.statSync(path.join(d, f)).isDirectory());
    const l2 = path.join(l1, dirs(l1)[0]!, "workers");
    const l3 = path.join(l2, dirs(l2)[0]!, "workers");
    expect(fs.existsSync(path.join(l3, dirs(l3)[0]!, "worker.json"))).toBe(true);
  });

  it("maxDepth 1 keeps workers flat: they get no subagents tool", async () => {
    const tools: string[][] = [];
    const parent = mk(
      undefined,
      (body) => (tools.push(toolNames(body)), reply("ok", body)),
      { dynamicSubagents: { model: "groq/w", maxDepth: 1 } }
    );
    await parent.workers.spawn(spec);
    await parent.workers.waitAll();
    expect(tools[0]).not.toContain("subagents");
  });

  it("a worker can only grant its children the tools it was granted itself", async () => {
    const pool = { lookup: tool({ description: "d", input: z.object({}), execute: () => "x" }), other: tool({ description: "d", input: z.object({}), execute: () => "y" }) };
    const parent = mk(
      undefined,
      (body) => {
        if (!systemText(body).includes("L1")) return reply("child", body);
        return lastTool(body) !== undefined
          ? reply(`result: ${lastTool(body)}`, body)
          : toolTurn(body, { command: "spawn", name: "kid", task: "go", tools: ["other"] });
      },
      { dynamicSubagents: { model: "groq/w", tools: pool } }
    );
    const launch = await parent.workers.spawn({ name: "top", instructions: "You are L1.", task: "start", tools: ["lookup"] });
    const r = await parent.workers.wait(launch.id);
    expect(r.text).toContain('Error: tools: unknown worker tool(s) "other"; the pool is [lookup]');
  });

  it("rejects a maxDepth that is not a whole number of at least 1 (Infinity and unset mean no limit)", () => {
    for (const bad of [0, -1, 1.5, "3", Number.NaN]) {
      expect(() => mk(undefined, echo, { dynamicSubagents: { model: "groq/w", maxDepth: bad } })).toThrow("dynamicSubagents.maxDepth");
    }
    expect(mk(undefined, echo).dynamicSubagents?.maxDepth).toBe(Infinity);
    expect(mk(undefined, echo, { dynamicSubagents: { model: "groq/w", maxDepth: Infinity } }).dynamicSubagents?.maxDepth).toBe(Infinity);
    expect(mk(undefined, echo, { dynamicSubagents: { model: "groq/w", maxDepth: 5 } }).dynamicSubagents?.maxDepth).toBe(5);
  });

  it("by default depth is unlimited: every level keeps its subagents tool and the setting reaches the children", () => {
    const parent = mk(undefined, echo, { dynamicSubagents: { model: "groq/w" } });
    const common = { name: "w", instructions: "", sessionId: "p1-sub-w", tools: {}, persistent: {} };
    const child = buildDynamicWorkerConfig(parent, common);
    expect(child.dynamicSubagents?.enabled).toBe(true);
    expect(child.dynamicSubagents?.maxDepth).toBe(Infinity);
    expect(() => new Agent({ ...child, baseUrl: "https://example.test/v1", apiKey: "k" })).not.toThrow(); // the child accepts it
    // A cap still counts down: 2 levels below the parent leaves 1 below its worker, and 1 leaves none.
    expect(buildDynamicWorkerConfig(mk(undefined, echo, { dynamicSubagents: { model: "groq/w", maxDepth: 2 } }), common).dynamicSubagents?.maxDepth).toBe(1);
    expect(buildDynamicWorkerConfig(mk(undefined, echo, { dynamicSubagents: { model: "groq/w", maxDepth: 1 } }), common).dynamicSubagents).toBeUndefined();
  });

  it("with no maxDepth a chain goes deeper than 3 levels", async () => {
    const byLevel: Record<string, string[]> = {};
    const deep: Handler = (body) => {
      const level = /L(\d)/.exec(systemText(body))?.[1];
      if (!level) return reply("parent", body);
      byLevel[level] ??= toolNames(body);
      if (level === "4") return reply("leaf", body);
      if (lastTool(body) !== undefined) return reply(`L${level} saw: ${lastTool(body)}`, body);
      return toolTurn(body, { command: "spawn", name: `kid${level}`, instructions: `You are L${Number(level) + 1}.`, task: "go" });
    };
    const parent = mk(undefined, deep, { dynamicSubagents: { model: "groq/w" } });
    const launch = await parent.workers.spawn({ name: "top", instructions: "You are L1.", task: "start" });
    await parent.workers.waitAll();
    const r = await parent.workers.wait(launch.id);
    expect(r.error).toBeUndefined();
    expect(byLevel["4"]).toContain("subagents"); // a 4th level exists and could still start workers
  });
});

describe("workerBudget: each worker's own spending cap", () => {
  const capped = (workerBudget: Record<string, unknown>, handler: Handler = echo) => mk(tmp(), handler, { dynamicSubagents: { model: "groq/w", workerBudget } });

  it("fails the call that goes over, keeps the worker open, and does not touch the parent", async () => {
    const parent = capped({ maxTotalTokens: 3 }); // every model turn costs 4 tokens in these tests
    const launch = await parent.workers.spawn(spec);
    const r = await parent.workers.wait(launch.id);
    expect(r.error).toContain("Token budget exceeded");
    expect(r.text).toContain("Error in worker");
    expect(r.metadata.isError).toBe(true);
    expect(parent.workers.list()).toHaveLength(1);
    expect((await parent.run("hello")).text).toBe("echo:hello"); // the parent has no budget of its own
  });

  it("counts per run: a spawn and every later message each get the full cap", async () => {
    const parent = capped({ maxTotalTokens: 5 });
    const launch = await parent.workers.spawn(spec);
    const first = await parent.workers.wait(launch.id);
    expect(first.error).toBeUndefined();
    await parent.workers.message(first.id, "one");
    expect((await parent.workers.wait(first.id)).error).toBeUndefined();
    await parent.workers.message(first.id, "two");
    expect((await parent.workers.wait(first.id)).error).toBeUndefined();
  });

  it("records failure on background task when over workerBudget, and workers have no cap unless one is set", async () => {
    const cappedParent = capped({ maxTotalTokens: 3 });
    const text = String(await cappedParent.tools["subagents"]!.execute({ command: "spawn", name: "r", task: "x" }, ctx));
    const id = /^\[worker (\S+)\] started in background/.exec(text)![1]!;
    const reply = await cappedParent.workers.wait(id);
    expect(reply.error).toContain("Token budget exceeded");
    const open = mk(undefined, echo);
    const openLaunch = await open.workers.spawn(spec);
    expect((await open.workers.wait(openLaunch.id)).error).toBeUndefined();
  });

  it("a chat worker is not capped by scheduledActionBudget (that cap is for scheduled runs only)", async () => {
    const parent = mk(tmp(), echo, { dynamicSubagents: { model: "groq/w", scheduledActionBudget: { maxTotalTokens: 1 } } });
    const launch = await parent.workers.spawn({ name: "r", task: "go" });
    const r = await parent.workers.wait(launch.id);
    expect(r.error).toBeUndefined();
    expect(parent.dynamicSubagents?.workerBudget).toBeUndefined();
  });

  it("a worker never borrows the agent's own budget: no workerBudget means no cap at all", async () => {
    const parent = mk(undefined, echo, { budget: { maxTotalTokens: 1, maxCostUsd: 0.0000001 }, dynamicSubagents: { model: "groq/w" } });
    const common = { name: "w", instructions: "", sessionId: "p1-sub-w", tools: {} };
    expect(buildDynamicWorkerConfig(parent, common).budget).toBeUndefined();
    expect(buildDynamicWorkerConfig(parent, { ...common, persistent: {} }).budget).toBeUndefined();
    expect(buildDynamicWorkerConfig(mk(undefined, echo), common).budget).toBeUndefined(); // nothing set anywhere
    const launch = await parent.workers.spawn(spec);
    expect((await parent.workers.wait(launch.id)).error).toBeUndefined(); // 4 tokens per turn would break the agent's own cap of 1
  });

  it("is each chat worker's own budget and is passed down to its workers; one-shot workers take scheduledActionBudget instead", () => {
    const parent = capped({ maxTotalTokens: 7, maxCostUsd: 0.5 });
    const common = { name: "w", instructions: "", sessionId: "p1-sub-w", tools: {} };
    const persistent = buildDynamicWorkerConfig(parent, { ...common, persistent: {} });
    expect(persistent.budget).toEqual({ maxTotalTokens: 7, maxCostUsd: 0.5 });
    expect(persistent.dynamicSubagents?.workerBudget).toEqual({ maxTotalTokens: 7, maxCostUsd: 0.5 });
    expect(buildDynamicWorkerConfig(parent, common).budget).toBeUndefined(); // a one-shot (scheduled) worker is not capped by workerBudget
    expect(buildDynamicWorkerConfig(mk(undefined, echo), common).budget).toBeUndefined();
    const both = mk(undefined, echo, { dynamicSubagents: { model: "groq/w", workerBudget: { maxTotalTokens: 7 }, scheduledActionBudget: { maxCostUsd: 2 } } });
    expect(buildDynamicWorkerConfig(both, common).budget).toEqual({ maxCostUsd: 2 });
    expect(buildDynamicWorkerConfig(both, { ...common, persistent: {} }).budget).toEqual({ maxTotalTokens: 7 });
  });

  it("rejects a cap that is not a number above 0", () => {
    for (const bad of [0, -1, "5", Number.NaN]) {
      expect(() => capped({ maxCostUsd: bad })).toThrow("dynamicSubagents.workerBudget.maxCostUsd");
      expect(() => capped({ maxTotalTokens: bad })).toThrow("dynamicSubagents.workerBudget.maxTotalTokens");
    }
  });
});

describe("a worker gets the parent's key, address and headers only for the same provider", () => {
  const conn = { apiKey: "sk-openai", baseUrl: "https://openai.test/v1", headers: { "x-gateway-key": "g-1" } };
  const common = { name: "w", instructions: "", sessionId: "s", tools: {} };
  // A model object that names its provider, as a program may write it (no catalog lookup).
  const spec = (provider: string, id: string) => ({ ...createGenericModelSpec(provider, "x"), id });
  const parentOn = (model: unknown, worker: unknown) =>
    new Agent({ model: model as string, ...conn, dynamicSubagents: { model: worker as string } });
  const sent = (config: { apiKey?: string; baseUrl?: string; headers?: Record<string, string> }) => [config.apiKey, config.baseUrl, config.headers];
  const none = [undefined, undefined, undefined];

  it("reads a model object by its own provider, on either side", () => {
    // The worker calls OpenRouter: the parent's OpenAI key must not go there, although the id starts with "openai/".
    expect(sent(buildDynamicWorkerConfig(parentOn("openai/gpt-5.5", spec("openrouter", "openai/gpt-5.5")), common))).toEqual(none);
    expect(sent(buildDynamicWorkerConfig(parentOn(spec("openrouter", "openai/gpt-5.5"), "openai/gpt-5.5-mini"), common))).toEqual(none);
    expect(sent(buildDynamicWorkerConfig(parentOn("openai/gpt-5.5", spec("openai", "gpt-5.5-mini")), common))).toEqual([conn.apiKey, conn.baseUrl, conn.headers]);
    expect(sent(buildDynamicWorkerConfig(parentOn(spec("openai", "gpt-5.5"), "openai/gpt-5.5-mini"), common))).toEqual([conn.apiKey, conn.baseUrl, conn.headers]);
  });

  it("sends the headers only with the key, and nothing to a model written without a provider", () => {
    expect(sent(buildDynamicWorkerConfig(parentOn("openai/gpt-5.5", "groq/llama-3.3-70b-versatile"), common))).toEqual(none);
    // Where a bare id goes depends on the catalog, which can change before the worker runs.
    expect(sent(buildDynamicWorkerConfig(parentOn("openai/gpt-5.5", "gpt-5.5-mini"), common))).toEqual(none);
    expect(sent(buildDynamicWorkerConfig(parentOn("gpt-5.5", "openai/gpt-5.5-mini"), common))).toEqual(none);
    expect(sent(buildDynamicWorkerConfig(parentOn("gpt-5.5", "gpt-5.5-mini"), common))).toEqual(none);
  });

  it("a sub-agent written as data follows the same rule, and never takes the headers", () => {
    const parent = new Agent({ model: "openai/gpt-5.5", ...conn });
    const data = { name: "helper", description: "Helps.", instructions: "Help." };
    expect(sent(buildSubAgentConfig(parent, { ...data, model: spec("openrouter", "openai/gpt-5.5") }, 0))).toEqual(none);
    expect(sent(buildSubAgentConfig(parent, { ...data, model: "openai/gpt-5.5-mini" }, 0))).toEqual([conn.apiKey, conn.baseUrl, undefined]);
  });
});

describe("nested dynamic worker crash recovery", () => {
  it("re-attaches a worker's saved child sub-agent even when the worker crashed before saving its first turn", async () => {
    const root = tmp();
    const workersDir = path.join(sessionDirFor(root, "p1"), "workers");
    const orchSessionId = "p1-sub-orch-11111111";
    const childSessionId = `${orchSessionId}-sub-kid-22222222`;
    // Simulate a running child saved under the orchestrator's background store while the orchestrator itself has no run marks yet.
    const childStore = BackgroundTaskStore.forSession(workersDir, orchSessionId);
    childStore.create({
      id: "kid-task-1",
      kind: "dynamic",
      workerId: "kid-22222222",
      workerName: "kid",
      workerSessionId: childSessionId,
      priorRunId: "",
      task: "finish child job",
      instructions: "You are child.",
      tools: [],
      wake: true,
      startedAt: Date.now(),
    });
    // Simulate an active orchestrator task saved under the parent's background store.
    const parentStore = BackgroundTaskStore.forSession(root, "p1");
    parentStore.create({
      id: "orch-task-1",
      kind: "dynamic",
      workerId: "orch-11111111",
      workerName: "orch",
      workerSessionId: orchSessionId,
      priorRunId: "",
      task: "coordinate",
      instructions: "You are orchestrator.",
      tools: [],
      wake: true,
      startedAt: Date.now(),
    });

    const seen: string[] = [];
    const restarted = mk(root, (body) => {
      const sys = systemText(body);
      if (sys.includes("You are child.")) {
        seen.push("child");
        return reply("child-done", body);
      }
      seen.push(`orch:${lastUser(body)}`);
      return reply("orch-done", body);
    });
    await restarted.resume();
    await restarted.workers.waitAll();
    expect(seen).toContain("child");
    expect(childStore.get("kid-task-1")?.status).not.toBe("running");
    await restarted.close();
  });
});
