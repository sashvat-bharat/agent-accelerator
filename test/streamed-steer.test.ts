import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { Agent, tool, type StreamEvent } from "../src/index.ts";
import { loadSessionDir, sessionDirFor } from "../src/session/store.ts";
import { sseFrame } from "./helpers.ts";

// stream(prompt, { enqueue: "steer" }) returns a stream of its own: the run's events from the moment the steer joins
// it, or the follow-up run that answers it when the run ended first. Breaking out of it never stops the run it joined.
const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
// One chat reply, streamed when the request asks for it.
const reply = (stream: boolean, message: Record<string, unknown>, finish: string): Response =>
  stream
    ? new Response(
        sseFrame({
          id: "r",
          choices: [
            {
              delta: message.tool_calls
                ? { tool_calls: (message.tool_calls as Record<string, unknown>[]).map((c, index) => ({ index, ...c })) }
                : { content: message.content },
            },
          ],
        }) +
          sseFrame({ id: "r", choices: [{ delta: {}, finish_reason: finish }], usage }) +
          "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } }
      )
    : new Response(
        JSON.stringify({ id: "r", choices: [{ message: { role: "assistant", ...message }, finish_reason: finish }], usage }),
        { status: 200 }
      );
// The model: "start" calls `slow`, "start-stop" calls `stopper` (both wait for `open()`), "fail" gets an HTTP 400; anything else answers its last user message.
const setup = (extra: Record<string, unknown> = {}) => {
  const prompts: string[][] = [];
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let started!: () => void;
  const running = new Promise<void>((r) => (started = r));
  const fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const users = body.messages.filter((m: { role: string }) => m.role === "user").map((m: { content: string }) => m.content);
    prompts.push(users);
    const last = body.messages.at(-1);
    if (last.role === "user" && last.content === "fail") return new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 });
    if (last.role === "user" && (last.content === "start" || last.content === "start-stop")) {
      const name = last.content === "start" ? "slow" : "stopper";
      return reply(body.stream === true, { content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: "{}" } }] }, "tool_calls");
    }
    return reply(body.stream === true, { content: `answer to ${users.at(-1)}` }, "stop");
  }) as unknown as typeof globalThis.fetch;
  const slow = tool({ name: "slow", description: "slow", input: z.object({}), execute: async () => (started(), await gate, "done") });
  const stopper = tool({
    name: "stopper",
    description: "stopper",
    input: z.object({}),
    execute: async (_i, ctx) => {
      started();
      await gate;
      return ctx.stop("enough");
    },
  });
  const agent = new Agent({ model: "groq/m", apiKey: "k", baseUrl: "https://x.test/v1", fetch, tools: { slow, stopper }, runRetries: 0, maxTurns: 5, ...extra });
  return { agent, prompts, open, running };
};
// Every event of a stream, read to its end (the error of a failed stream is kept, not thrown).
const collect = async (s: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> => {
  const events: StreamEvent[] = [];
  try {
    for await (const e of s) events.push(e);
  } catch {
    // why: the tests look at the events and at result().
  }
  return events;
};
const text = (events: StreamEvent[]) => events.filter((e) => e.type === "text_delta").map((e) => e.delta).join("");
const count = (events: StreamEvent[], type: string) => events.filter((e) => e.type === type).length;
const errorName = (p: Promise<unknown>) => p.then(() => "resolved", (e: Error) => e.name);
// What a promise settled with, or "pending" when it has not settled within `ms` (a stream that never ends fails fast).
const within = (p: Promise<unknown>, ms = 500): Promise<unknown> =>
  Promise.race([p.then((v) => v, (e: unknown) => e), new Promise((r) => setTimeout(() => r("pending"), ms))]);
const roots: string[] = [];
afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop() as string, { recursive: true, force: true });
});

describe("a streamed steer", () => {
  it("that joins a streaming run gets its own stream, from its injection, with the run's answer", async () => {
    const { agent, open, running } = setup();
    const first = agent.stream("start");
    const firstEvents = collect(first);
    await running;
    const deltas: string[] = [];
    const steer = agent.stream("steer", { enqueue: "steer", onDelta: (t) => deltas.push(t) });
    expect(steer).not.toBe(first);
    const steerEvents = collect(steer);
    open();
    const [fe, se] = await Promise.all([firstEvents, steerEvents]);
    const res = await first.result();
    expect(res.text).toBe("answer to steer");
    expect(await steer.result()).toBe(res);
    expect(se[0]).toMatchObject({ type: "steer_injected", injectedPrompt: "steer" });
    expect([count(se, "tool_start"), count(se, "done"), text(se), deltas.join("")]).toEqual([0, 1, "answer to steer", "answer to steer"]);
    // The first caller still gets the whole run.
    expect([count(fe, "tool_start"), count(fe, "steer_injected"), count(fe, "done"), text(fe)]).toEqual([1, 1, 1, "answer to steer"]);
  });

  it("that the run never reached gets the follow-up run that answers it, streamed", async () => {
    const { agent, open, running, prompts } = setup();
    const first = agent.stream("start-stop");
    await running;
    const steer = agent.stream("steer", { enqueue: "steer" });
    const steerEvents = collect(steer);
    open();
    const firstRes = await first.result();
    expect(firstRes.finishReason).toBe("stopped");
    const se = await steerEvents;
    const res = await steer.result();
    expect(res).not.toBe(firstRes);
    expect([res.text, text(se), count(se, "done")]).toEqual(["answer to steer", "answer to steer", 1]);
    expect(prompts.at(-1)?.at(-1)).toBe("steer");
  });

  it("into a run(): ends with that run's answer when it joins, and streams its follow-up when it does not", async () => {
    const joins = setup();
    const run = joins.agent.run("start");
    await joins.running;
    const steer = joins.agent.stream("steer", { enqueue: "steer" });
    const steerEvents = collect(steer);
    joins.open();
    const res = await run;
    expect(await steer.result()).toBe(res);
    expect([res.text, count(await steerEvents, "done")]).toEqual(["answer to steer", 1]);

    const late = setup();
    const stopped = late.agent.run("start-stop");
    await late.running;
    const lateSteer = late.agent.stream("steer", { enqueue: "steer" });
    const lateEvents = collect(lateSteer);
    late.open();
    expect((await stopped).finishReason).toBe("stopped");
    expect([(await lateSteer.result()).text, text(await lateEvents)]).toEqual(["answer to steer", "answer to steer"]);
  });

  it("breaking out of it after it joined never stops the run", async () => {
    const { agent, open, running } = setup();
    const first = agent.stream("start");
    await running;
    const steer = agent.stream("steer", { enqueue: "steer" });
    const seen: string[] = [];
    const reading = (async () => {
      for await (const e of steer) {
        seen.push(e.type);
        break;
      }
    })();
    open();
    await reading;
    expect(seen).toEqual(["steer_injected"]);
    expect((await first.result()).text).toBe("answer to steer");
    expect(await errorName(steer.result())).toBe("AbortError");
  });

  it("cancelled before it joins: the run never sees it", async () => {
    const { agent, open, running, prompts } = setup();
    const first = agent.stream("start");
    await running;
    const steer = agent.stream("steer", { enqueue: "steer" });
    expect(agent.steerPendingCount).toBe(1);
    steer.cancel();
    expect(agent.steerPendingCount).toBe(0);
    open();
    expect((await first.result()).text).toBe("answer to start");
    expect(await errorName(steer.result())).toBe("AbortError");
    expect(prompts.flat()).not.toContain("steer");
  });

  it("cancelled before it joins: it leaves the saved session at once", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "accel-steer-"));
    roots.push(root);
    const { agent, open, running } = setup({ persist: { dir: root } });
    const dir = sessionDirFor(root, agent.sessionId);
    const first = agent.stream("start");
    await running;
    const steer = agent.stream("steer", { enqueue: "steer" });
    await new Promise((r) => setTimeout(r, 15));
    expect(loadSessionDir(dir)?.session.pending?.steer.map((p) => p.prompt)).toEqual(["steer"]);
    steer.cancel();
    await new Promise((r) => setTimeout(r, 15));
    expect(loadSessionDir(dir)?.session.pending).toBeUndefined(); // the run is still busy in its tool
    open();
    await first.result();
  });

  it("fails with its answer's error: a run() it joined fails, or the steer is dropped", async () => {
    const joined = setup();
    const run = joined.agent.run("start");
    await joined.running;
    const steer = joined.agent.stream("fail", { enqueue: "steer" });
    joined.open();
    const runError = await run.then(() => undefined, (e: unknown) => e);
    expect(runError).toBeInstanceOf(Error);
    expect(await within(steer.result())).toBe(runError);

    // A steer whose own signal aborted is dropped when the run ends before reaching it.
    const dropped = setup();
    const stopped = dropped.agent.stream("start-stop");
    await dropped.running;
    const ac = new AbortController();
    const late = dropped.agent.stream("steer", { enqueue: "steer", signal: ac.signal });
    ac.abort();
    dropped.open();
    await stopped.result();
    expect(((await within(late.result())) as Error).name).toBe("AbortError");
    expect(dropped.prompts.flat()).not.toContain("steer");
  });

  it("cancelled while it waits in the queue as a follow-up: it never runs", async () => {
    const { agent, open, running, prompts } = setup();
    const first = agent.stream("start-stop");
    await running;
    const one = agent.stream("steer one", { enqueue: "steer" });
    const two = agent.stream("steer two", { enqueue: "steer" });
    open();
    await first.result();
    const waiting = agent.pendingCount; // both late steers are queued; "steer one" may have started already
    expect(waiting).toBeGreaterThan(0);
    two.cancel();
    expect(agent.pendingCount).toBe(waiting - 1);
    expect((await one.result()).text).toBe("answer to steer one");
    expect(await errorName(two.result())).toBe("AbortError");
    await new Promise((r) => setTimeout(r, 30)); // a follow-up that wrongly stayed queued would run now
    expect(prompts.flat()).not.toContain("steer two");
  });
});
