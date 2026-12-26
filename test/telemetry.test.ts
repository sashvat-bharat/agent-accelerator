import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { telemetryBus, AssistantMessageEventStream } from "../src/index.ts";
import { GoogleInteractionsProvider, clearInteractionChains } from "../src/providers/google.ts";
import { emitProviderWarning, clearEmittedWarnings, clearSessionRouting } from "../src/providers.ts";

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_CONSOLE = { ...console };
afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  Object.assign(console, ORIGINAL_CONSOLE);
  clearInteractionChains();
  clearSessionRouting();
});

function collect(): { events: Array<{ code: string; data?: any; level?: string }>; off: () => void } {
  const events: Array<{ code: string; data?: any; level?: string }> = [];
  const off = telemetryBus.onEvent((e) => events.push(e));
  return { events, off };
}

describe("telemetry bus is the single sink", () => {
  it("provider capability warnings reach the bus and are never printed", () => {
    const { events, off } = collect();
    const printed: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) console[method] = (m: unknown) => void printed.push(String(m));
    try {
      clearEmittedWarnings();
      emitProviderWarning({ provider: "google", capability: "cache retention", requested: "long", reason: "r", fallback: "f" });
      const ev = events.find((e) => e.code === "provider_warning");
      expect(ev?.level).toBe("warn");
      expect(ev?.data).toMatchObject({ provider: "google", capability: "cache retention", requested: "long" });
      expect(printed).toEqual([]); // the SDK prints nothing: a program shows bus events itself
      // Deduped: a repeat does not re-emit.
      emitProviderWarning({ provider: "google", capability: "cache retention", requested: "long", reason: "r", fallback: "f" });
      expect(events.filter((e) => e.code === "provider_warning")).toHaveLength(1);
    } finally {
      off();
    }
  });

  it("Google chain expiry is reported on the bus", async () => {
    const { events, off } = collect();
    const ok = {
      id: "v1_t",
      object: "interaction",
      status: "completed",
      steps: [{ type: "model_output", content: [{ type: "text", text: "ok" }] }],
      usage: { total_tokens: 3, total_input_tokens: 1, total_output_tokens: 2 },
    };
    (globalThis as any).fetch = async () => new Response(JSON.stringify(ok), { status: 200 });
    const provider = new GoogleInteractionsProvider();
    const realNow = Date.now;
    try {
      await provider.generate("gemini-3.5-flash-lite", { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", sessionId: "s-bus" });
      (Date as any).now = () => realNow() + 24 * 3600 * 1000;
      await provider.generate(
        "gemini-3.5-flash-lite",
        { messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: [{ type: "text", text: "ok" }] }, { role: "user", content: "again" }] },
        { apiKey: "k", sessionId: "s-bus" }
      );
      expect(events.some((e) => e.code === "interaction_chain_ttl_expired")).toBe(true);
    } finally {
      (Date as any).now = realNow;
      off();
    }
  });

  it("stream buffer overflow is reported on the bus", () => {
    const { events, off } = collect();
    try {
      const s = new AssistantMessageEventStream({ maxBufferedEvents: 2 });
      for (let i = 0; i < 5; i++) s.push({ type: "text_delta", delta: String(i) });
      expect(s.getDroppedCount()).toBe(3);
      expect(events.filter((e) => e.code === "stream_buffer_overflow")).toHaveLength(3);
    } finally {
      off();
    }
  });

  it("a catalog cache that cannot be written is reported (subprocess: catalog state is module-global)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-tel-"));
    try {
      const blocker = path.join(dir, "not-a-dir"); // a FILE where the cache dir should be
      fs.writeFileSync(blocker, "x");
      const script = path.join(dir, "probe.ts");
      fs.writeFileSync(
        script,
        `import { refreshModelCatalog, setConfigs, telemetryBus } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/index.ts"))};
setConfigs({ values: { catalog_cache_dir: ${JSON.stringify(blocker)} } });
const seen = [];
telemetryBus.onEvent((e) => seen.push(e.code));
globalThis.fetch = async () => new Response(JSON.stringify({
  google: { models: { "gemini-3.5-flash-lite": { id: "gemini-3.5-flash-lite", name: "G" } } },
  openai: { models: { "gpt-5": { id: "gpt-5", name: "O" } } },
  anthropic: { models: { "claude-sonnet-5-5": { id: "claude-sonnet-5-5", name: "A" } } },
  openrouter: { models: { "x/y": { id: "x/y", name: "R", modalities: { input: ["text"], output: ["text"] } } } },
}), { status: 200 });
const st = await refreshModelCatalog({ force: true });
console.log(JSON.stringify({ loaded: st.loaded, seen }));`
      );
      const proc = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
      const out = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      const res = JSON.parse(out.trim().split("\n").pop()!);
      expect(res.loaded).toBe(true); // in-memory catalog still served
      expect(res.seen).toContain("catalog_cache_write_failed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("telemetry.persist", () => {
  it("appends bus events as NDJSON under <home>/telemetry and never writes thinking text", async () => {
    const { Agent, telemetryBus } = await import("../src/index.ts");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "accel-tel-home-"));
    const agent = new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", home, telemetry: { persist: true } });
    telemetryBus.emit({ code: "tool.call_started", message: "m", data: { toolCallId: "c1" } });
    telemetryBus.emit({ code: "turn.thinking", message: "secret reasoning", data: { thinking: "x" } });
    const dir = path.join(home, "telemetry");
    const lines = fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n"));
    const codes = lines.map((l) => JSON.parse(l).code);
    expect(codes).toContain("tool.call_started");
    expect(codes).not.toContain("turn.thinking");
    expect(agent.home).toBe(path.resolve(home));
  });

  it("writes nothing unless asked", async () => {
    const { Agent, telemetryBus } = await import("../src/index.ts");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "accel-tel-off-"));
    new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", home });
    telemetryBus.emit({ code: "tool.call_started", message: "m" });
    expect(fs.existsSync(path.join(home, "telemetry"))).toBe(false);
  });
});
