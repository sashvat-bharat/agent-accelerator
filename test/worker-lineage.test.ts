import { describe, it, expect } from "bun:test";
import { Agent, type SubAgentExecutionMetadata } from "../src/index.ts";
import { sseFrame } from "./helpers.ts";

// Worker events name the tool call that started the worker, and worker metadata carries its run lineage: the run that
// started it (`parentRunId`) and the run at the top of the tree (`rootRunId`), handed down to the workers it starts.
const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
type Call = { id: string; name: string; args: Record<string, unknown> };
// One reply, streamed when the request asks for it: tool calls, or text.
const reply = (body: any, answer: string | Call[]): Response => {
  const calls = typeof answer === "string" ? undefined : answer.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }));
  const finish = calls ? "tool_calls" : "stop";
  if (!body.stream)
    return new Response(JSON.stringify({ id: "r", choices: [{ message: { role: "assistant", content: calls ? null : answer, ...(calls ? { tool_calls: calls } : {}) }, finish_reason: finish }], usage }), {
      status: 200,
    });
  const delta = calls ? { tool_calls: calls.map((c, index) => ({ index, ...c })) } : { content: answer };
  return new Response(sseFrame({ id: "r", choices: [{ delta }] }) + sseFrame({ id: "r", choices: [{ delta: {}, finish_reason: finish }], usage }) + "data: [DONE]\n\n", {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
};
const answered = (body: any) => body.messages.some((m: { role: string }) => m.role === "tool");
const spawn = (id: string): Call => ({ id, name: "subagents", args: { command: "spawn", name: "digger", instructions: "Dig.", task: "dig" } });
// Every model: the root ("p") makes `rootCalls` once; the helper ("h") calls `deep` once when `nested`; the others answer.
const fetchFor = (rootCalls: Call[], nested = false) =>
  (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (body.model === "p") return reply(body, answered(body) ? "done" : rootCalls);
    if (body.model === "h") return reply(body, nested && !answered(body) ? [{ id: "call_deep", name: "deep", args: { task: "go deeper" } }] : "helped");
    return reply(body, `${body.model} answer`);
  }) as unknown as typeof fetch;
const base = { apiKey: "k", baseUrl: "https://example.test/v1" };
// The root agent: a fixed worker `helper` (with its own fixed worker `deep`) and dynamic workers.
const setup = (rootCalls: Call[], nested = false) => {
  const fetch = fetchFor(rootCalls, nested);
  const envelopes: SubAgentExecutionMetadata[] = []; // what the helper's own workers report, seen by its afterTool hook
  const deep = new Agent({ ...base, name: "deep", description: "d", model: "groq/d", fetch });
  const helper = new Agent({
    ...base,
    name: "helper",
    description: "h",
    model: "groq/h",
    fetch,
    subagents: [deep],
    hooks: { afterTool: (_call, r) => void envelopes.push(...((r.result as { _subagentMetadata?: SubAgentExecutionMetadata[] })._subagentMetadata ?? [])) },
  });
  const root = new Agent({ ...base, model: "groq/p", fetch, subagents: [helper], dynamicSubagents: { model: "groq/w", maxSpawn: 4 } });
  return { root, envelopes };
};
const lastRunId = (agent: Agent) => agent.runMarks.at(-1)?.id;

describe("worker events", () => {
  it("name the tool call that started each worker, also for parallel calls of one worker", async () => {
    const { root } = setup([
      { id: "call_a", name: "helper", args: { task: "one" } },
      { id: "call_b", name: "helper", args: { task: "two" } },
      spawn("call_c"),
    ]);
    await root.stream("go").result();
    const replies = await root.waitForSubagents();
    expect(replies.map((r) => r.metadata.name).sort()).toEqual(["digger", "helper", "helper"]);
    for (const r of replies) {
      const trace = root.track(r.metadata.trackingId ?? "");
      expect(trace?.status).toBe("done");
      expect(trace?.steps.length).toBeGreaterThan(0);
    }
  });
});

describe("worker lineage", () => {
  it("gives a fixed and a dynamic worker the run that started them as parent and root", async () => {
    const { root } = setup([{ id: "call_a", name: "helper", args: { task: "one" } }, spawn("call_c")]);
    await root.run("go");
    const replies = await root.waitForSubagents();
    const runId = lastRunId(root);
    expect(runId).toBeDefined();
    expect(replies.map((s) => [s.metadata.name, s.metadata.parentRunId, s.metadata.rootRunId]).sort()).toEqual([
      ["digger", runId, runId],
      ["helper", runId, runId],
    ]);
    expect(replies.every((s) => typeof s.metadata.runId === "string" && s.metadata.runId !== runId)).toBe(true);
  });

  it("hands the root run down: a worker's own worker has the worker's run as parent", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { BackgroundTaskStore } = await import("../src/session/background.ts");
    const { sessionDirFor } = await import("../src/session/store.ts");
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-fixed-lineage-"));
    try {
      const fetch = fetchFor([{ id: "call_a", name: "helper", args: { task: "one" } }], true);
      const deep = new Agent({ ...base, name: "deep", description: "d", model: "groq/d", fetch });
      const helper = new Agent({ ...base, name: "helper", description: "h", model: "groq/h", fetch, subagents: [deep] });
      const root = new Agent({ ...base, model: "groq/p", sessionId: "lead", persist: { dir: rootDir }, fetch, subagents: [helper] });
      await root.run("go");
      const firstRunId = root.runMarks[0]?.id;
      const [helperReply] = await root.waitForSubagents();
      await root.waitForIdle();
      const helperRun = helperReply?.metadata.runId;
      const deepTask = BackgroundTaskStore.forSession(
        path.join(sessionDirFor(rootDir, "lead"), "workers"),
        helperReply!.metadata.sessionId!
      ).list()[0];
      const deepMeta = deepTask?.result?.metadata;
      expect([deepMeta?.name, deepMeta?.parentRunId, deepMeta?.rootRunId]).toEqual(["deep", helperRun, firstRunId]);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("hands the root run down through dynamic workers too", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { BackgroundTaskStore } = await import("../src/session/background.ts");
    const { sessionDirFor } = await import("../src/session/store.ts");
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-lineage-"));
    try {
      const lastUser = (body: any) => [...body.messages].reverse().find((m: { role: string }) => m.role === "user")?.content;
      const fetch = (async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        if (body.model === "p") return reply(body, answered(body) ? "done" : [spawn("call_c")]);
        const nest = lastUser(body) === "dig" && !answered(body);
        return reply(body, nest ? [{ id: "call_n", name: "subagents", args: { command: "spawn", name: "deeper", instructions: "Dig.", task: "dig deeper" } }] : "found");
      }) as unknown as typeof globalThis.fetch;
      const root = new Agent({
        ...base,
        model: "groq/p",
        sessionId: "lead",
        persist: { dir: rootDir },
        fetch,
        dynamicSubagents: { model: "groq/w", maxSpawn: 4 },
      });
      await root.run("go");
      const firstRunId = root.runMarks[0]?.id;
      const [diggerReply] = await root.workers.waitAll();
      await root.waitForIdle();
      const digger = diggerReply?.metadata;
      const diggerSessionDir = path.join(sessionDirFor(rootDir, "lead"), "workers", digger!.sessionId!);
      const deeperTask = BackgroundTaskStore.forSession(path.join(sessionDirFor(rootDir, "lead"), "workers"), digger!.sessionId!).list()[0];
      const deeper = deeperTask?.result?.metadata;
      expect(fs.existsSync(diggerSessionDir)).toBe(true);
      expect([digger?.parentRunId, digger?.rootRunId]).toEqual([firstRunId, firstRunId]);
      expect([deeper?.parentRunId, deeper?.rootRunId]).toEqual([digger?.runId, firstRunId]);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("is unset for a worker started outside a run", async () => {
    const { root } = setup([]);
    const launch = await root.workers.spawn({ name: "digger", instructions: "Dig.", task: "dig" });
    const r = await root.workers.wait(launch.id);
    expect([typeof r.metadata.runId, r.metadata.parentRunId, r.metadata.rootRunId]).toEqual(["string", undefined, undefined]);
  });
});
