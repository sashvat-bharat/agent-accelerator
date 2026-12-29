import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { Agent, tool, ConfigError, telemetryBus } from "../src/index.ts";
import { loadSessionDir, sessionDirFor, JOURNAL_FILE } from "../src/session/store.ts";

const roots: string[] = [];
const children: Array<{ kill: (signal?: NodeJS.Signals | number) => void }> = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "accel-resume-"));
  roots.push(d);
  return d;
};
afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});
const settle = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise<never>(() => {});

const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const textReply = (text: string) => json({ id: "r", choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], usage });
const callsReply = (names: string[]) =>
  json({
    id: "r",
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: names.map((n) => ({ id: `call_${n}`, type: "function", function: { name: n, arguments: "{}" } })),
        },
      },
    ],
    usage,
  });
const mk = (root: string, fetchImpl: (body: any) => Promise<Response>, extra: Record<string, unknown> = {}) =>
  new Agent({
    model: "groq/test-model",
    apiKey: "k",
    baseUrl: "https://example.test/v1",
    sessionId: "s1",
    persist: { dir: root },
    fetch: (async (_url: string, init: RequestInit) => fetchImpl(JSON.parse(String(init.body)))) as unknown as typeof fetch,
    ...extra,
  });
const lastUser = (body: any): string => [...body.messages].reverse().find((m: any) => m.role === "user")?.content;

describe("resume after a cut-off run", () => {
  it("a clean run leaves nothing to resume, and its conversation is loaded", async () => {
    const root = tmp();
    await mk(root, async () => textReply("hi")).run("one");
    await settle();
    let calls = 0;
    const again = mk(root, async () => (calls++, textReply("never")));
    expect(again.interrupted()).toEqual([]);
    expect(again.context.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(await again.resume()).toBeUndefined();
    expect(calls).toBe(0);
  });

  it("the disk is up to date the moment `await run()` returns, including how the run ended", async () => {
    const root = tmp();
    const agent = mk(root, async () => textReply("hi"));
    await agent.run("one");
    // No waiting: the run's ending is already saved.
    expect(loadSessionDir(sessionDirFor(root, "s1"))!.session.runs!.map((r) => r.end)).toEqual(["done"]);
  });

  it("explicit mode loads nothing to run, lists the cut-off run and resume() continues it from the saved conversation", async () => {
    const root = tmp();
    mk(root, () => never(), { resume: "explicit" }).run("write the report"); // hangs: the process 'dies' here
    await settle();
    const seen: any[] = [];
    const agent = mk(root, async (body) => (seen.push(body), textReply("report done")), { resume: "explicit" });
    await settle();
    expect(seen).toHaveLength(0); // explicit: nothing ran by itself
    const [cut] = agent.interrupted();
    expect(cut!.prompt).toBe("write the report");
    expect(cut!.pendingToolCalls).toEqual([]);
    const res = await agent.resume();
    expect(res!.text).toBe("report done");
    expect(seen).toHaveLength(1);
    expect(lastUser(seen[0])).toBe("write the report"); // the saved prompt, sent once, not repeated
    expect(seen[0].messages.filter((m: any) => m.role === "user")).toHaveLength(1);
    expect(agent.interrupted()).toEqual([]);
    await settle();
    const runs = loadSessionDir(sessionDirFor(root, "s1"))!.session.runs!;
    expect(runs.map((r) => r.end)).toEqual(["done"]);
  });

  it("does not force a tool again when the cut-off run had already called it, and still does when it had not", async () => {
    const tools = { send: tool({ description: "s", input: z.object({}), execute: async () => "sent" }) };
    for (const calledBeforeCrash of [true, false]) {
      const root = tmp();
      let asked = 0;
      mk(root, async () => (calledBeforeCrash && ++asked === 1 ? callsReply(["send"]) : never()), {
        tools,
        toolChoice: "required",
        resume: "explicit",
      }).run("send it"); // hangs after the tool, or before the first answer: the process 'dies' there
      await settle();
      const seen: any[] = [];
      const agent = mk(root, async (body) => (seen.push(body), textReply("done")), { tools, toolChoice: "required", resume: "explicit" });
      await agent.resume();
      expect(seen[0].tool_choice ?? "auto").toBe(calledBeforeCrash ? "auto" : "required");
    }
  });

  // Some models number their calls from 0 in every turn, so two turns of one run use the same id.
  const sameId = (name: string, text: string, stream: boolean) => {
    const calls = [{ index: 0, id: "call_0", type: "function", function: { name, arguments: "{}" } }];
    const message = { role: "assistant", content: text, tool_calls: calls };
    const choice = stream ? { delta: message, finish_reason: "tool_calls" } : { message, finish_reason: "tool_calls" };
    const body = { id: "r", choices: [choice], usage };
    if (!stream) return json(body);
    return new Response(`data: ${JSON.stringify(body)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  it("a cut-off call never gets the saved result of an earlier turn's call that had the same id", async () => {
    // A very long second turn folds the journal into a whole snapshot, so both ways of saving a turn are covered.
    for (const { stream, padding } of [
      { stream: false, padding: 0 },
      { stream: false, padding: 4_300_000 },
      { stream: true, padding: 4_300_000 },
    ]) {
      const root = tmp();
      let transfers = 0;
      const tools = {
        balance: tool({ description: "b", input: z.object({}), execute: async () => "100" }),
        transfer: tool({ description: "t", input: z.object({}), replay: "safe", execute: async () => (++transfers === 1 ? never() : "moved") }),
      };
      let asked = 0;
      const agent = mk(root, async () => (++asked === 1 ? sameId("balance", "", stream) : sameId("transfer", "x".repeat(padding), stream)), { tools, resume: "explicit" });
      if (stream) agent.stream("pay").result().catch(() => {});
      else agent.run("pay");
      for (let i = 0; i < 200 && transfers === 0; i++) await settle(); // hangs in transfer
      const seen: any[] = [];
      const again = mk(root, async (body) => (seen.push(body), textReply("done")), { tools, resume: "explicit" });
      await again.resume();
      expect(transfers).toBe(2); // it ran again, as a replay-safe tool with no result does
      expect(seen[0].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content)).toEqual(["100", "moved"]);
    }
  });

  it("finishes only the tool calls that have no saved result", async () => {
    const root = tmp();
    const runs = { a: 0, b: 0 };
    let hangB = true;
    const tools = {
      tool_a: tool({ description: "a", input: z.object({}), execute: async () => `A:${++runs.a}` }),
      tool_b: tool({ description: "b", input: z.object({}), replay: "safe", execute: async () => (runs.b++, hangB ? never() : `B:${runs.b}`) }),
    };
    mk(root, async () => callsReply(["tool_a", "tool_b"]), { tools, resume: "explicit" }).run("do both"); // tool_b hangs forever
    await settle(60);
    expect(runs).toEqual({ a: 1, b: 1 });
    hangB = false;
    const seen: any[] = [];
    const agent = mk(root, async (body) => (seen.push(body), textReply("both done")), { tools, resume: "explicit" });
    expect(agent.interrupted()[0]!.pendingToolCalls.sort()).toEqual(["tool_a", "tool_b"]);
    const res = await agent.resume();
    expect(res!.text).toBe("both done");
    expect(runs).toEqual({ a: 1, b: 2 }); // A was NOT run again; B was
    const results = seen[0].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
    expect(results).toEqual(["A:1", "B:2"]); // A's saved result, B's fresh one, in call order
    expect(res!.toolResults.map((r) => r.name)).toEqual(["tool_a", "tool_b"]);
  });

  it("a cut-off call never gets the saved result of an earlier run's call that had the same id", async () => {
    const root = tmp();
    let sends = 0;
    let hang = false;
    const tools = {
      send_mail: tool({ description: "send", input: z.object({}), execute: async () => (hang ? never() : `sent #${++sends}`) }),
    };
    // Every run's call gets the same short id (`call_send_mail`), as some endpoints do with `call_0`.
    const model = async (body: any) => (body.messages.at(-1).role === "user" ? callsReply(["send_mail"]) : textReply("ok"));
    const first = mk(root, model, { tools, resume: "explicit" });
    expect((await first.run("one")).text).toBe("ok");
    hang = true;
    first.run("two"); // its call hangs: the process 'dies' here
    await settle();
    expect(sends).toBe(1);
    expect(loadSessionDir(sessionDirFor(root, "s1"))!.session.tools ?? []).toEqual([]); // run one's result is not run two's
    const seen: any[] = [];
    const agent = mk(root, async (body) => (seen.push(body), textReply("done")), { tools, resume: "explicit" });
    expect(agent.toolRecords).toEqual([]);
    await agent.resume();
    const results = seen[0].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
    expect(results[0]).toBe("sent #1"); // run one's call, answered in its own run
    expect(results.at(-1)).toMatch(/send_mail.*interrupted/); // run two's call: not "sent #1"
    expect(sends).toBe(1); // not replay-safe: not sent again
  });

  it("a cut-off call of a tool that is not replay-safe is NOT run again: the model gets an interrupted result", async () => {
    const root = tmp();
    const runs = { mail: 0, read: 0, safe: 0 };
    const mkTools = (hang: boolean) => ({
      send_mail: tool({ description: "m", input: z.object({}), execute: async () => (runs.mail++, hang ? never() : "sent") }),
      read_file: tool({ description: "r", input: z.object({}), idempotent: true, execute: async () => (runs.read++, hang ? never() : "file") }),
      lookup: tool({ description: "l", input: z.object({}), replay: "safe", execute: async () => (runs.safe++, hang ? never() : "found") }),
    });
    mk(root, async () => callsReply(["send_mail", "read_file", "lookup"]), { tools: mkTools(true), resume: "explicit" }).run("go");
    await settle(60);
    expect(runs).toEqual({ mail: 1, read: 1, safe: 1 });
    const seen: any[] = [];
    const events: string[] = [];
    const off = telemetryBus.onEvent((e) => e.code === "tool.call_interrupted" && events.push(String((e.data as any).toolName)));
    const agent = mk(root, async (body) => (seen.push(body), textReply("ok")), { tools: mkTools(false), resume: "explicit" });
    const res = await agent.resume();
    off();
    expect(res!.text).toBe("ok");
    expect(runs).toEqual({ mail: 1, read: 2, safe: 2 }); // the mail was not sent a second time
    const results = seen[0].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
    expect(results[0]).toMatch(/send_mail.*interrupted/);
    expect(results.slice(1)).toEqual(["file", "found"]);
    expect(res!.toolResults[0]!.isError).toBe(true);
    expect(events).toEqual(["send_mail"]);
    // the note is saved: a second restart does not decide again
    expect(agent.toolRecords.map((t) => t.name).sort()).toEqual(["lookup", "read_file", "send_mail"]);
  });

  it("automatic mode resumes at construction, a run() right after queues behind it, and waiting prompts follow in order", async () => {
    const root = tmp();
    const first = mk(root, () => never(), { resume: "explicit" });
    first.run("busy");
    await settle();
    void first.steer("steer text");
    void first.queue("queued text");
    await settle();
    const seen: string[] = [];
    const agent = mk(root, async (body) => (seen.push(lastUser(body)), textReply(`re: ${lastUser(body)}`)));
    expect(agent.pendingCount).toBe(2); // restored from the journal
    const after = agent.run("typed right after the restart");
    await after;
    expect(seen).toEqual(["busy", "steer text", "queued text", "typed right after the restart"]);
  });

  it("persist.loadLimits refuses a bigger saved session at construction, and leaves its files alone", async () => {
    const root = tmp();
    const first = mk(root, () => never(), { resume: "explicit" });
    first.context.messages.push({ role: "user", content: "earlier" });
    first.run("busy"); // cut off with two messages saved
    await settle();
    const dir = sessionDirFor(root, "s1");
    const before = fs.readdirSync(dir).map((f) => [f, fs.statSync(path.join(dir, f)).mtimeMs]);
    let refused: unknown;
    try {
      mk(root, async () => textReply("x"), { resume: "explicit", persist: { dir: root, loadLimits: { maxMessages: 1 } } });
    } catch (err) {
      refused = err;
    }
    expect((refused as Error | undefined)?.name).toBe("SessionLoadError");
    expect(fs.readdirSync(dir).map((f) => [f, fs.statSync(path.join(dir, f)).mtimeMs])).toEqual(before);
    const roomy = mk(root, async () => textReply("x"), { resume: "explicit", persist: { dir: root, loadLimits: { maxMessages: 2 } } });
    expect(roomy.interrupted().map((r) => r.prompt)).toEqual(["busy"]);
  });

  it("a new run() in explicit mode closes the cut-off one as abandoned", async () => {
    const root = tmp();
    mk(root, () => never(), { resume: "explicit" }).run("lost");
    await settle();
    const agent = mk(root, async () => textReply("fresh"), { resume: "explicit" });
    await agent.run("something else");
    await settle();
    expect(agent.interrupted()).toEqual([]);
    expect(loadSessionDir(sessionDirFor(root, "s1"))!.session.runs!.map((r) => r.end)).toEqual(["abandoned", "done"]);
  });

  // A first process that dies busy, with a steer and a queued prompt waiting (both saved in the journal).
  const dieWithWaitingPrompts = async (root: string): Promise<void> => {
    const first = mk(root, () => never(), { resume: "explicit" });
    first.run("busy");
    await settle();
    void first.steer("steer text");
    void first.queue("queued text");
    await settle();
  };
  const waitingEntry = (prompt: string) => ({ runId: "", startedAt: 0, prompt, pendingToolCalls: [], waiting: true });

  it("explicit mode lists the prompts that were waiting after the cut-off run, and resume() runs them in that order", async () => {
    const root = tmp();
    await dieWithWaitingPrompts(root);
    const seen: string[] = [];
    const agent = mk(root, async (body) => (seen.push(lastUser(body)), textReply(`re: ${lastUser(body)}`)), { resume: "explicit" });
    await settle();
    expect(seen).toEqual([]); // explicit: nothing ran by itself
    const listed = agent.interrupted();
    expect(listed.map((r) => [r.prompt, r.waiting ?? false])).toEqual([["busy", false], ["steer text", true], ["queued text", true]]);
    expect(listed.slice(1)).toEqual([waitingEntry("steer text"), waitingEntry("queued text")]);
    expect(agent.pendingCount).toBe(2);
    expect((await agent.resume())!.text).toBe("re: busy");
    await settle();
    expect(seen).toEqual(["busy", "steer text", "queued text"]);
    expect([agent.interrupted(), agent.pendingCount]).toEqual([[], 0]);
  });

  it("explicit mode: prompts that were waiting wait for resume(), also behind a new run(), and stay saved", async () => {
    const root = tmp();
    await dieWithWaitingPrompts(root);
    const seen: string[] = [];
    const agent = mk(root, async (body) => (seen.push(lastUser(body)), textReply(`re: ${lastUser(body)}`)), { resume: "explicit" });
    await agent.run("something else"); // closes the cut-off run as abandoned
    await settle();
    expect(seen).toEqual(["something else"]); // the waiting prompts did not run behind it
    expect(agent.interrupted()).toEqual([waitingEntry("steer text"), waitingEntry("queued text")]);
    expect(agent.pendingCount).toBe(2);
    expect(loadSessionDir(sessionDirFor(root, "s1"))!.session.pending!.queue.map((p) => p.prompt)).toEqual(["steer text", "queued text"]);
    expect(await agent.resume()).toBeUndefined(); // nothing was cut off: it runs the waiting prompts
    await settle();
    expect(seen).toEqual(["something else", "steer text", "queued text"]);
    expect(agent.interrupted()).toEqual([]);
  });

  it("waiting prompts with pictures come back with paths inside the session folder, and send the right bytes", async () => {
    const root = tmp();
    const first = mk(root, () => never(), { resume: "explicit" });
    first.run("busy");
    await settle();
    const steerPng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
    const queuePng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 2]);
    void first.steer([{ type: "text", text: "steer picture" }, { type: "image", image: steerPng, mimeType: "image/png" }]);
    void first.queue([{ type: "text", text: "queued picture" }, { type: "image", image: queuePng, mimeType: "image/png" }]);
    await settle();
    const dir = sessionDirFor(root, "s1");
    const pending = loadSessionDir(dir)!.session.pending!;
    const pathOf = (w: { prompt: unknown }) => (w.prompt as any[])[1].image as string;
    for (const w of [...pending.steer, ...pending.queue]) {
      expect(path.isAbsolute(pathOf(w))).toBe(true);
      expect(path.dirname(pathOf(w))).toBe(path.join(dir, "media"));
      expect(fs.existsSync(pathOf(w))).toBe(true);
    }
    const sent: string[] = [];
    const agent = mk(
      root,
      async (body) => {
        const last = [...body.messages].reverse().find((m: any) => m.role === "user");
        if (Array.isArray(last.content)) sent.push(last.content.find((p: any) => p.type === "image_url").image_url.url);
        return textReply("seen");
      },
      { resume: "explicit" }
    );
    const failures: string[] = [];
    const off = telemetryBus.onEvent((e) => e.code === "agent.resume_failed" && failures.push(e.message));
    try {
      await agent.resume();
      await settle(60);
    } finally {
      off();
    }
    expect(failures).toEqual([]);
    const dataUrl = (bytes: Uint8Array) => `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
    expect(sent).toEqual([dataUrl(steerPng), dataUrl(queuePng)]);
  });

  it("explicit mode: clearQueue() drops the prompts that were waiting", async () => {
    const root = tmp();
    await dieWithWaitingPrompts(root);
    const agent = mk(root, async () => textReply("x"), { resume: "explicit" });
    expect(agent.clearQueue()).toBe(2);
    expect([agent.pendingCount, agent.interrupted().map((r) => r.prompt)]).toEqual([0, ["busy"]]);
    await settle();
    expect(loadSessionDir(sessionDirFor(root, "s1"))!.session.pending).toBeUndefined();
  });

  it("a new run() after a cut-off batch tells the model the real result of a tool that finished", async () => {
    const root = tmp();
    const runs = { a: 0, b: 0 };
    const tools = {
      tool_a: tool({ description: "a", input: z.object({}), execute: async () => `sent email #${++runs.a}` }),
      tool_b: tool({ description: "b", input: z.object({}), execute: async () => (runs.b++, never()) }),
    };
    mk(root, async () => callsReply(["tool_a", "tool_b"]), { tools, resume: "explicit" }).run("do both"); // tool_b hangs: cut off
    await settle(60);
    const seen: any[] = [];
    const agent = mk(root, async (body) => (seen.push(body), textReply("ok")), { tools, resume: "explicit" });
    await agent.run("what happened?");
    expect(runs).toEqual({ a: 1, b: 1 }); // nothing ran again
    const results = seen[0].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
    expect(results[0]).toBe("sent email #1"); // the real result, not "interrupted"
    expect(results[1]).toMatch(/^Error: tool_call 'tool_b' \(call_tool_b\) has no result because the run was interrupted/);
    expect(lastUser(seen[0])).toBe("what happened?");
    // The saved conversation keeps the real result too, and the cut-off run is closed.
    const saved = loadSessionDir(sessionDirFor(root, "s1"))!.session;
    const savedA = saved.messages.flatMap((m: any) => (m.role === "tool" ? m.content : [])).find((p: any) => p.id === "call_tool_a");
    expect(savedA.result).toBe("sent email #1");
    expect(saved.runs!.map((r) => r.end)).toEqual(["abandoned", "done"]);
    // The new run starts after the recovered results: its turn begins with its own prompt.
    expect(
      agent.runMarks
        .filter((m) => m.end === "done" || m.end === "stopped")
        .map((m) => agent.context.messages[m.i]?.content)
    ).toEqual(["what happened?"]);
  });

  it("a complete answer whose ending note was lost is closed without calling the model", async () => {
    const root = tmp();
    await mk(root, async () => textReply("all good")).run("question");
    await settle();
    const file = path.join(sessionDirFor(root, "s1"), JOURNAL_FILE);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").split("\n").filter((l) => !l.includes('"t":"end"')).join("\n"));
    let calls = 0;
    const agent = mk(root, async () => (calls++, textReply("no")), { resume: "explicit" });
    expect(agent.interrupted()).toHaveLength(1);
    expect(await agent.resume()).toBeUndefined();
    expect(calls).toBe(0);
    expect(agent.interrupted()).toEqual([]);
  });

  it("resume() on a busy agent says so, and a second resume() shares the first", async () => {
    const root = tmp();
    mk(root, () => never(), { resume: "explicit" }).run("cut");
    await settle();
    const agent = mk(root, () => never(), { resume: "explicit" });
    const a = agent.resume();
    expect(agent.resume()).toBe(a);
    const busy = mk(tmp(), () => never());
    busy.run("x");
    expect(() => busy.resume()).toThrow(/idle/);
  });

  it("an automatic resume that fails is reported on the bus, not thrown from the constructor", async () => {
    const root = tmp();
    mk(root, () => never(), { resume: "explicit" }).run("cut");
    await settle();
    const seen: string[] = [];
    const off = telemetryBus.onEvent((e) => seen.push(e.code));
    try {
      mk(root, async () => new Response(JSON.stringify({ error: { message: "bad" } }), { status: 400 }));
      await settle(30);
      expect(seen).toContain("agent.resumed");
      expect(seen).toContain("agent.resume_failed");
    } finally {
      off();
    }
  });

  it("rejects an unknown resume option", () => {
    expect(() => new Agent({ model: "google/gemini-3.5-flash-lite", resume: "sometimes" as never })).toThrow(ConfigError);
  });
});

describe("a real kill -9", () => {
  it("never repeats a tool that already finished, and finishes the one that did not", async () => {
    const root = tmp();
    const work = tmp();
    const srcIndex = path.resolve(import.meta.dir, "../src/index.ts");
    const code = `
      import { Agent, tool, setConfigs } from ${JSON.stringify(srcIndex)};
      import { z } from "zod";
      import * as fs from "node:fs";
      setConfigs({ values: { catalog_refresh: "off" } });
      const bump = (f) => fs.appendFileSync(process.env.WORK + "/" + f, "x");
      const tools = {
        tool_a: tool({ description: "a", input: z.object({}), execute: async () => { bump("a"); return "A-result"; } }),
        tool_b: tool({ description: "b", input: z.object({}), execute: async () => { await new Promise((r) => setTimeout(r, 200)); bump("b"); console.log("ready"); await new Promise(() => {}); } }),
      };
      const fetchImpl = async () => new Response(JSON.stringify({ id: "r", choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [
        { id: "call_a", type: "function", function: { name: "tool_a", arguments: "{}" } },
        { id: "call_b", type: "function", function: { name: "tool_b", arguments: "{}" } } ] } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
      const agent = new Agent({ model: "groq/test-model", apiKey: "k", baseUrl: "https://example.test/v1", fetch: fetchImpl, persist: { dir: process.env.ROOT }, sessionId: "crash", tools });
      await agent.run("do both");
    `;
    const child = Bun.spawn(["bun", "-e", code], {
      cwd: path.resolve(import.meta.dir, ".."),
      env: { ...process.env, ROOT: root, WORK: work },
      stdout: "pipe",
      stderr: "pipe",
    });
    children.push(child);
    const reader = child.stdout.getReader();
    let seen = "";
    while (!seen.includes("ready")) {
      const { done, value } = await reader.read();
      if (done) throw new Error("child ended early: " + (await new Response(child.stderr).text()));
      seen += new TextDecoder().decode(value);
    }
    child.kill("SIGKILL");
    await child.exited;

    const count = (f: string): number => (fs.existsSync(path.join(work, f)) ? fs.readFileSync(path.join(work, f), "utf8").length : 0);
    expect({ a: count("a"), b: count("b") }).toEqual({ a: 1, b: 1 });
    const bodies: any[] = [];
    const agent = new Agent({
      model: "groq/test-model",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "crash",
      persist: { dir: root },
      resume: "explicit",
      fetch: (async (_u: string, init: RequestInit) => (bodies.push(JSON.parse(String(init.body))), textReply("finished"))) as unknown as typeof fetch,
      tools: {
        tool_a: tool({ description: "a", input: z.object({}), execute: async () => (fs.appendFileSync(path.join(work, "a"), "x"), "A-again") }),
        tool_b: tool({ description: "b", input: z.object({}), replay: "safe", execute: async () => (fs.appendFileSync(path.join(work, "b"), "x"), "B-result") }),
      },
    });
    expect(agent.interrupted()).toHaveLength(1);
    const res = await agent.resume();
    expect(res!.text).toBe("finished");
    expect({ a: count("a"), b: count("b") }).toEqual({ a: 1, b: 2 }); // the finished tool was not repeated
    expect(bodies[0].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content)).toEqual(["A-result", "B-result"]);
  });
});

describe("reset()", () => {
  it("clears the run's saved tool results and run marks but keeps the spending totals", async () => {
    const root = tmp();
    const replies = [() => callsReply(["ping"]), () => textReply("done")];
    const agent = mk(root, async () => replies.shift()!(), {
      tools: { ping: tool({ description: "ping", input: z.object({}), execute: () => "pong" }) },
    });
    await agent.run("go");
    expect(agent.toolRecords).toHaveLength(1);
    const turns = agent.usageTotals.turns;
    expect(turns).toBe(2);

    agent.reset();
    expect(agent.toolRecords).toHaveLength(0);
    expect(agent.runMarks).toHaveLength(0);
    expect(agent.usageTotals.turns).toBe(turns); // spending is not conversation
    expect(agent.usageReport().agent.turns).toBe(turns);

    agent.persistNow();
    await settle();
    const journal = fs.readFileSync(path.join(sessionDirFor(root, "s1"), JOURNAL_FILE), "utf8");
    expect(journal).not.toContain('"t":"tool"'); // the fresh snapshot carries no tool results of the cleared run
  });
});
