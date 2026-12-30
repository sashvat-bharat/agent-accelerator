import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  loadSubAgentTraces,
  readSubAgentTrace,
  saveSubAgentTracesToDir,
  subagentsDirPath,
  subagentTraceFileName,
  writeSubAgentTrace,
} from "../src/session/subagents.ts";
import { loadSessionDir, saveSessionDir, sessionDirFor, type PersistedSubAgentTrace } from "../src/session/store.ts";
import { Agent } from "../src/index.ts";

const roots: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "accel-subagents-files-"));
  roots.push(d);
  return d;
};
afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

const sampleTrace = (overrides: Partial<PersistedSubAgentTrace> = {}): PersistedSubAgentTrace => ({
  trackingId: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
  name: "codebase-auditing-agent",
  sessionId: "s1-sub-audit",
  parentSessionId: "s1",
  status: "done",
  task: "Audit auth module",
  turns: 2,
  steps: [{ turn: 1, type: "assistant", text: "Scanning...", timestamp: 1 }],
  ...overrides,
});

describe("per-subagent trace files", () => {
  it("writes and reads a trace file under <sessionDir>/subagents/<name>-<trackingId>.json", () => {
    const dir = tmp();
    const trace = sampleTrace();
    const written = writeSubAgentTrace(dir, trace);
    expect(written).toBe(path.join(subagentsDirPath(dir), "codebase-auditing-agent-a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4.json"));
    expect(readSubAgentTrace(dir, trace.trackingId)).toEqual(trace);
  });

  it("loads all valid traces and skips corrupt JSON files", () => {
    const dir = tmp();
    const a = sampleTrace({ trackingId: "11111111111111111111111111111111", name: "researcher" });
    const b = sampleTrace({ trackingId: "22222222222222222222222222222222", name: "verifier", status: "error" });
    saveSubAgentTracesToDir(dir, { [a.trackingId]: a, [b.trackingId]: b });
    fs.writeFileSync(path.join(subagentsDirPath(dir), "broken.json"), "{not json", "utf8");
    const loaded = loadSubAgentTraces(dir);
    expect(Object.keys(loaded).sort()).toEqual([a.trackingId, b.trackingId]);
    expect(loaded[b.trackingId]?.status).toBe("error");
  });

  it("sanitizes unsafe worker names and rejects empty tracking ids", () => {
    expect(subagentTraceFileName({ name: "../../evil name!", trackingId: "abcdef123456" })).toBe("evil-name-abcdef123456.json");
    expect(() => subagentTraceFileName({ name: "ok", trackingId: "../" })).toThrow();
  });

  it("saveSessionDir stores traces in subagents/ and keeps session.json clean while loadSessionDir merges them back", () => {
    const root = tmp();
    const agent = new Agent({ model: "groq/x", apiKey: "k", baseUrl: "https://example.test/v1", sessionId: "clean-1" });
    const trace = sampleTrace({ parentSessionId: "clean-1" });
    agent.subagentTraces[trace.trackingId] = { ...trace, sessionId: trace.sessionId ?? "", parentSessionId: "clean-1" };
    const dir = saveSessionDir(root, agent);
    const rawSnapshot = JSON.parse(fs.readFileSync(path.join(dir, "session.json"), "utf8")) as Record<string, unknown>;
    expect(rawSnapshot.subagents).toBeUndefined();
    expect(readSubAgentTrace(dir, trace.trackingId)).toEqual(trace);
    const reloaded = loadSessionDir(sessionDirFor(root, "clean-1"));
    expect(reloaded?.session.subagents?.[trace.trackingId]).toEqual(trace);
  });

  it("drops cached step arrays from closed dynamic workers while preserving the on-disk trace", async () => {
    const root = tmp();
    const ok = (async () =>
      new Response(
        JSON.stringify({
          id: "r",
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as unknown as typeof fetch;
    const parent = new Agent({
      model: "groq/p",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      sessionId: "p-mem",
      persist: { dir: root },
      fetch: ok,
      dynamicSubagents: { model: "groq/w", tools: {} },
    });
    const launch = await parent.workers.spawn({ name: "auditor", task: "check" });
    await parent.workers.wait(launch.id);
    await parent.flushPersist();
    parent.workers.close(launch.id);
    const afterClose = await parent.workers.wait(launch.id);
    expect(afterClose.metadata.steps).toBeUndefined();
    const rawId = launch.trackingId?.split("-").pop() ?? "";
    expect(readSubAgentTrace(sessionDirFor(root, "p-mem"), rawId)?.trackingId).toBe(rawId);
    await parent.close();
  });
});
