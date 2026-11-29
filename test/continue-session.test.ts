import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, loadSessionFile } from "../src/index.ts";
import { loadSessionDir, sessionDirFor } from "../src/session/store.ts";

// An Agent opened on a saved session continues it, finished or not: it never starts empty and overwrites it.
const roots: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "accel-continue-"));
  roots.push(d);
  return d;
};
afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop() as string, { recursive: true, force: true });
});
const settle = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
const reply = (text: string) =>
  new Response(JSON.stringify({ id: "r", choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], usage }), {
    status: 200,
  });
// An agent whose model answers `re: <last user message>`, recording every request's user and assistant turns.
const mk = (persist: Record<string, unknown>, seen: string[][] = []) =>
  new Agent({
    model: "groq/m",
    apiKey: "k",
    baseUrl: "https://x.test/v1",
    sessionId: "chat-1",
    persist,
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const turns = body.messages.filter((m: any) => m.role !== "system");
      seen.push(turns.map((m: any) => `${m.role}: ${m.content}`));
      return reply(`re: ${turns.at(-1).content}`);
    }) as unknown as typeof fetch,
  });

describe("an Agent opened on a finished saved session", () => {
  it("continues it (folder): history, run marks and spending come back, and nothing is overwritten", async () => {
    const root = tmp();
    const first = mk({ dir: root });
    await first.run("one");
    await settle();
    const seen: string[][] = [];
    const again = mk({ dir: root }, seen);
    expect(again.context.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(again.runMarks.map((m) => [m.i, m.end])).toEqual([[0, "done"]]);
    expect(again.usageTotals.turns).toBe(1); // run one's model call, saved with the session
    await again.run("two");
    await settle();
    expect(seen[0]).toEqual(["user: one", "assistant: re: one", "user: two"]); // the model sees the conversation so far
    const saved = loadSessionDir(sessionDirFor(root, "chat-1"))!.session;
    expect(saved.messages).toHaveLength(4);
    expect(saved.runs!.map((m) => m.end)).toEqual(["done", "done"]);
    expect(saved.usage?.turns).toBe(2);
  });

  it("continues it (single file)", async () => {
    const file = path.join(tmp(), "chat.json");
    await mk({ file }).run("one");
    await settle();
    const seen: string[][] = [];
    const again = mk({ file }, seen);
    expect(again.context.messages).toHaveLength(2);
    await again.run("two");
    await settle();
    expect(seen[0]).toEqual(["user: one", "assistant: re: one", "user: two"]);
    expect(loadSessionFile(file)?.messages).toHaveLength(4);
  });

  it("brings back the worker traces, and the next save keeps them", async () => {
    const root = tmp();
    const first = mk({ dir: root });
    await first.run("one");
    const id = "0123456789abcdef0123456789abcdef";
    first.subagentTraces[id] = { trackingId: id, name: "helper", sessionId: "w1", parentSessionId: "chat-1", status: "done", task: "t", turns: 1, steps: [] };
    first.persistNow();
    await settle();
    const again = mk({ dir: root });
    expect(again.track(id)?.name).toBe("helper");
    await again.run("two");
    await settle();
    expect(Object.keys(loadSessionDir(sessionDirFor(root, "chat-1"))!.session.subagents ?? {})).toEqual([id]);
  });

  it("reset() still starts over", async () => {
    const root = tmp();
    await mk({ dir: root }).run("one");
    await settle();
    const seen: string[][] = [];
    const again = mk({ dir: root }, seen);
    again.reset();
    await again.run("fresh");
    expect(seen[0]).toEqual(["user: fresh"]);
  });
});
