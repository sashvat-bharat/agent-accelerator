import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { Agent, fauxProvider, tool, type ToolDefinition } from "../src/index.ts";
import { executeToolCalls } from "../src/tools/executor.ts";

// `maxConcurrency` limits how many calls of a tool run at once in the whole process: across batches, agents and their
// copies of the tool, and a call holds its slot until the tool's own work ends, also after a timeout gave up on it.
const settle = (ms = 10) => new Promise((r) => setTimeout(r, ms));
// A tool body that counts how many of its calls run at once and waits for `open()` (or `ms`) before it ends.
const counter = () => {
  let running = 0;
  let max = 0;
  let started = 0;
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const execute = async (_input: unknown, _ctx?: unknown, ms?: number) => {
    started++;
    max = Math.max(max, ++running);
    await (ms === undefined ? gate : settle(ms));
    running--;
    return "ok";
  };
  return { execute, open, stats: () => ({ max, started, running }) };
};
const call = (name: string, id = "c1") => ({ id, name, arguments: {} });
const batch = (t: ToolDefinition, id = "c1") => executeToolCalls({ tools: { [t.name ?? "t"]: t }, toolCalls: [call(t.name ?? "t", id)] });

describe("maxConcurrency", () => {
  it("holds across batches, and across copies of the tool", async () => {
    const c = counter();
    const t = tool({ name: "one_at_a_time", description: "d", input: z.object({}), maxConcurrency: 1, execute: (i, ctx) => c.execute(i, ctx, 20) });
    const wrapped: ToolDefinition = { ...t, execute: (i, ctx) => t.execute(i, ctx) }; // as an agent wraps an image tool
    await Promise.all([batch(t, "a"), batch({ ...t }, "b"), batch(wrapped, "c")]);
    expect(c.stats()).toMatchObject({ max: 1, started: 3 });
  });

  it("holds across two agents that share the tool", async () => {
    const c = counter();
    const t = tool({ name: "lookup", description: "d", input: z.object({}), maxConcurrency: 1, execute: (i, ctx) => c.execute(i, ctx, 20) });
    const agent = () => new Agent({ ...fauxProvider([{ toolCalls: [{ name: "lookup", arguments: {} }] }, "done"]).config, tools: { lookup: t }, runRetries: 0 });
    await Promise.all([agent().run("go"), agent().run("go")]);
    expect(c.stats()).toMatchObject({ max: 1, started: 2 });
  });

  it("counts a plain tool object by its execute function", async () => {
    const c = counter();
    const execute = (i: unknown) => c.execute(i, undefined, 20);
    const plain = { name: "plain", description: "d", input: z.object({}), maxConcurrency: 1, execute } as ToolDefinition;
    await Promise.all([batch(plain, "a"), batch({ ...plain }, "b")]);
    expect(c.stats().max).toBe(1);
  });

  it("keeps a timed-out call's slot until the tool's own work ends, and times out waiters after timeoutMs", async () => {
    const c = counter();
    const t = tool({ name: "stubborn", description: "d", input: z.object({}), maxConcurrency: 1, timeoutMs: 20, execute: c.execute }); // ignores its signal
    const [timedOut] = await batch(t, "a");
    expect([timedOut?.isError, String(timedOut?.result)]).toEqual([true, expect.stringContaining("timed out")]);
    const [busy] = await batch(t, "b"); // times out waiting for the stuck slot instead of hanging forever
    expect([busy?.isError, String(busy?.result)]).toEqual([true, expect.stringContaining("free tool slot")]);
    expect(c.stats()).toMatchObject({ started: 1, running: 1 });
    c.open();
    await settle(10);
    expect(c.stats()).toMatchObject({ max: 1, started: 1, running: 0 });
  });

  it("refuses to retry after a timeout while the first attempt is still running", async () => {
    const c = counter();
    const t = tool({ name: "retried", description: "d", input: z.object({}), maxConcurrency: 1, timeoutMs: 20, maxAttempts: 2, execute: c.execute });
    const [res] = await batch(t);
    expect(res?.isError).toBe(true);
    expect(c.stats()).toMatchObject({ started: 1, running: 1 });
    c.open();
    await settle(10);
    expect(c.stats()).toMatchObject({ max: 1, started: 1, running: 0 });
  });

  it("answers a call with bad arguments at once, without waiting for a slot", async () => {
    const c = counter();
    const t = tool({ name: "busy", description: "d", input: z.object({ q: z.string() }), maxConcurrency: 1, execute: c.execute });
    const running = executeToolCalls({ tools: { busy: t }, toolCalls: [{ id: "a", name: "busy", arguments: { q: "x" } }] });
    await settle();
    const [bad] = await Promise.race([batch(t, "b"), settle(200).then(() => ["still waiting"] as const)]);
    expect(typeof bad === "object" && bad.isError).toBe(true);
    c.open();
    await running;
    expect((await executeToolCalls({ tools: { busy: t }, toolCalls: [{ id: "c", name: "busy", arguments: { q: "y" } }] }))[0]?.isError).toBe(false);
  });

  it("leaves a tool without it free to run in parallel", async () => {
    const c = counter();
    const t = tool({ name: "free", description: "d", input: z.object({}), execute: (i, ctx) => c.execute(i, ctx, 20) });
    await Promise.all([batch(t, "a"), batch(t, "b")]);
    expect(c.stats().max).toBe(2);
  });

  it("keeps separate semaphores for copies of a tool with different maxConcurrency limits", async () => {
    const c = counter();
    const one = tool({ name: "shared_limit", description: "d", input: z.object({}), maxConcurrency: 1, execute: (i, ctx) => c.execute(i, ctx, 25) });
    const two: ToolDefinition = { ...one, maxConcurrency: 2 };
    await batch(one, "first"); // creates the limit-1 semaphore first
    await Promise.all([batch(two, "a"), batch(two, "b")]);
    expect(c.stats().max).toBe(2);
  });

  it("does not let waiting serial tool calls block unrelated fast tools", async () => {
    const c = counter();
    const slow = tool({ name: "serial_slow", description: "d", input: z.object({}), maxConcurrency: 1, execute: c.execute });
    const fast = tool({ name: "fast", description: "d", input: z.object({}), execute: async () => "quick" });
    const many = Array.from({ length: 10 }, (_, i) => call("serial_slow", `s${i}`));
    const batchDone = executeToolCalls({ tools: { serial_slow: slow, fast }, toolCalls: [...many, call("fast", "f1")] });
    // Even while 10 serial_slow calls wait behind s0, fast runs immediately without waiting for global batch slots.
    await settle(15);
    expect(c.stats().started).toBe(1);
    c.open();
    const results = await batchDone;
    expect(results.find((r) => r.id === "f1")?.result).toBe("quick");
  });
});
