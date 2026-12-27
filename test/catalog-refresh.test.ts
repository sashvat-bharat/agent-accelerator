import { describe, it, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getCacheDir } from "../src/models/catalog.ts";

const SRC_INDEX = path.resolve(import.meta.dir, "../src/index.ts");

const catalog = () => ({
  google: { models: { "gemini-3.5-flash-lite": { id: "gemini-3.5-flash-lite", name: "G" } } },
  openai: { models: { "gpt-5": { id: "gpt-5", name: "O" } } },
  anthropic: { models: { "claude-sonnet-5-5": { id: "claude-sonnet-5-5", name: "A" } } },
  openrouter: { models: { "x/y": { id: "x/y", name: "R", modalities: { input: ["text"], output: ["text"] } } } },
});

/** Writes a catalog cache the way a refresh does: one shard per provider, then meta.json. */
function writeCache(dir: string, fetchedAt: number, ttlMs: number): void {
  const data = catalog() as Record<string, { models: Record<string, unknown> }>;
  const counts: Record<string, number> = { anthropic: 0 };
  for (const p of ["google", "openai", "openrouter"]) {
    fs.mkdirSync(path.join(dir, p), { recursive: true });
    fs.writeFileSync(path.join(dir, p, "models.json"), JSON.stringify({ version: 1, provider: p, models: data[p]!.models }));
    counts[p] = Object.keys(data[p]!.models).length;
  }
  fs.mkdirSync(path.join(dir, "anthropic"), { recursive: true });
  fs.writeFileSync(path.join(dir, "anthropic", "models.json"), JSON.stringify({ version: 1, provider: "anthropic", models: {} }));
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ version: 2, fetchedAt, ttlMs, source: "test", counts }));
}

/** Runs `body` in a fresh Bun process (catalog state is module-global) and returns its JSON line. */
async function inSubprocess(cacheDir: string, body: string): Promise<any> {
  const script = path.join(cacheDir, "probe.ts");
  fs.writeFileSync(
    script,
    `import { ensureModelCatalogFresh, getCatalogStatus, setConfigs } from ${JSON.stringify(SRC_INDEX)};\nconst CACHE_DIR = ${JSON.stringify(cacheDir)};\nsetConfigs({ values: { catalog_cache_dir: CACHE_DIR } });\n${body}`
  );
  const proc = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  const code = await proc.exited;
  if (code !== 0) throw new Error(`probe failed: ${await new Response(proc.stderr).text()}`);
  return JSON.parse(out.trim().split("\n").pop()!);
}

describe("catalog cache location", () => {
  it("lives in <home>/catalog and follows setHome", async () => {
    const { setHome } = await import("../src/index.ts");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "accel-home-"));
    try {
      expect(getCacheDir()).toBe(path.resolve(".agent-accel", "catalog"));
      setHome(home);
      expect(getCacheDir()).toBe(path.join(path.resolve(home), "catalog"));
    } finally {
      setHome();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("ensureModelCatalogFresh: stale-while-revalidate + failure backoff", () => {
  it("an expired but loaded catalog never delays the caller, and a failed refresh is not retried for 10 minutes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-cat-"));
    try {
      writeCache(dir, Date.now() - 3_600_000, 1000);
      const res = await inSubprocess(
        dir,
        `
let calls = 0;
globalThis.fetch = async () => { calls++; await new Promise((r) => setTimeout(r, 300)); throw new Error("offline"); };
const before = getCatalogStatus();
const t0 = Date.now();
const s1 = await ensureModelCatalogFresh();
const waited = Date.now() - t0;
await new Promise((r) => setTimeout(r, 450));
const afterFirst = calls;
await ensureModelCatalogFresh();
await ensureModelCatalogFresh();
await new Promise((r) => setTimeout(r, 50));
console.log(JSON.stringify({ loaded: before.loaded, expired: before.isExpired, s1loaded: s1.loaded, waited, afterFirst, final: calls }));
`
      );
      expect(res.loaded).toBe(true);
      expect(res.expired).toBe(true);
      expect(res.s1loaded).toBe(true);
      expect(res.waited).toBeLessThan(150); // served stale immediately; fetch takes 300ms
      expect(res.afterFirst).toBe(1);
      expect(res.final).toBe(1); // backoff: no hammering after the failure
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a cold start (nothing loaded) waits for the download", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-cat-"));
    try {
      const res = await inSubprocess(
        dir,
        `
const payload = ${JSON.stringify(catalog())};
let calls = 0;
globalThis.fetch = async () => { calls++; await new Promise((r) => setTimeout(r, 120)); return new Response(JSON.stringify(payload), { status: 200 }); };
const before = getCatalogStatus();
const t0 = Date.now();
const s = await ensureModelCatalogFresh();
console.log(JSON.stringify({ before: before.loaded, after: s.loaded, waited: Date.now() - t0, calls, models: s.modelCount }));
`
      );
      expect(res.before).toBe(false);
      expect(res.after).toBe(true);
      expect(res.waited).toBeGreaterThanOrEqual(100);
      expect(res.calls).toBe(1);
      expect(res.models).toBe(4);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the catalog_refresh setting off never touches the network automatically", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-cat-"));
    try {
      writeCache(dir, 1, 1000);
      const res = await inSubprocess(
        dir,
        `
setConfigs({ values: { catalog_cache_dir: CACHE_DIR, catalog_refresh: "off" } });
let calls = 0;
globalThis.fetch = async () => { calls++; throw new Error("must not be called"); };
const s = await ensureModelCatalogFresh();
await new Promise((r) => setTimeout(r, 50));
console.log(JSON.stringify({ loaded: s.loaded, expired: s.isExpired, calls }));
`
      );
      expect(res).toEqual({ loaded: true, expired: true, calls: 0 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("catalog shards on disk", () => {
  const full = () => ({
    google: { models: { "gemini-2.5-flash": { id: "gemini-2.5-flash" }, "gemini-3.5-flash": { id: "gemini-3.5-flash", name: "G", description: "big text" } } },
    openai: { models: { "gpt-4o": { id: "gpt-4o" }, "gpt-5": { id: "gpt-5" } } },
    anthropic: { models: { "claude-opus-4-8": { id: "claude-opus-4-8" }, "claude-opus-5": { id: "claude-opus-5" } } },
    openrouter: { models: { "x/y": { id: "x/y", modalities: { input: ["text"], output: ["text"] } }, "x/img": { id: "x/img", modalities: { input: ["text"], output: ["text", "image"] } } } },
    groq: { models: { llama: { id: "llama" } } },
  });

  it("a refresh writes one shard per provider plus meta.json, never the full payload", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-cat-"));
    try {
      const res = await inSubprocess(
        dir,
        `
globalThis.fetch = async () => new Response(JSON.stringify(${JSON.stringify(full())}), { status: 200 });
const s = await ensureModelCatalogFresh();
console.log(JSON.stringify({ loaded: s.loaded, providers: s.providerCount, models: s.modelCount }));
`
      );
      expect(res).toEqual({ loaded: true, providers: 4, models: 4 });
      const read = (p: string) => JSON.parse(fs.readFileSync(path.join(dir, p), "utf8"));
      expect(Object.keys(read("google/models.json").models)).toEqual(["gemini-3.5-flash"]);
      expect(read("google/models.json").models["gemini-3.5-flash"].description).toBe("big text");
      expect(Object.keys(read("openai/models.json").models)).toEqual(["gpt-5"]);
      expect(Object.keys(read("anthropic/models.json").models)).toEqual(["claude-opus-5"]);
      expect(Object.keys(read("openrouter/models.json").models)).toEqual(["x/y"]);
      expect(read("meta.json").counts).toEqual({ google: 1, openai: 1, anthropic: 1, openrouter: 1 });
      expect(fs.existsSync(path.join(dir, "groq"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("only meta.json is read at start: a shard is read on its first lookup (a damaged one then reads as unknown)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-cat-"));
    try {
      writeCache(dir, Date.now(), 3_600_000);
      fs.writeFileSync(path.join(dir, "google", "models.json"), "{ not json");
      const res = await inSubprocess(
        dir,
        `
import { getModelFromCatalog } from ${JSON.stringify(SRC_INDEX)};
const status = getCatalogStatus();
console.log(JSON.stringify({ loaded: status.loaded, models: status.modelCount, google: !!getModelFromCatalog("google", "gemini-3.5-flash-lite"), openai: !!getModelFromCatalog("openai", "gpt-5") }));
`
      );
      expect(res).toEqual({ loaded: true, models: 3, google: false, openai: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("with no catalog on disk a failed download loads nothing (cold start), and a failed download keeps what is on disk", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-cat-"));
    try {
      const res = await inSubprocess(
        dir,
        `
import { refreshModelCatalog } from ${JSON.stringify(SRC_INDEX)};
globalThis.fetch = async () => { throw new Error("offline"); };
const before = getCatalogStatus().loaded;
const after = (await refreshModelCatalog({ force: true })).loaded;
console.log(JSON.stringify({ before, after }));
`
      );
      expect(res).toEqual({ before: false, after: false });
      writeCache(dir, Date.now(), 3_600_000);
      const kept = await inSubprocess(
        dir,
        `
import { refreshModelCatalog } from ${JSON.stringify(SRC_INDEX)};
globalThis.fetch = async () => { throw new Error("offline"); };
console.log(JSON.stringify({ loaded: (await refreshModelCatalog({ force: true })).loaded }));
`
      );
      expect(kept.loaded).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("refreshing by hand says what went wrong", () => {
  it("a failed download keeps the saved catalog and says why in the status; a good one has no error", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-cat-"));
    try {
      writeCache(dir, Date.now(), 3_600_000);
      const res = await inSubprocess(
        dir,
        `
import { refreshModelCatalog } from ${JSON.stringify(SRC_INDEX)};
const replies = [
  () => { throw new Error("offline"); },
  () => new Response("down", { status: 503, statusText: "Service Unavailable" }),
  () => new Response("<html>", { status: 200 }),
  () => new Response(JSON.stringify({ nope: 1 }), { status: 200 }),
  () => new Response(JSON.stringify(${JSON.stringify(catalog())}), { status: 200 }),
];
const out = [];
for (const reply of replies) {
  globalThis.fetch = async () => reply();
  const s = await refreshModelCatalog({ force: true });
  out.push([s.loaded, s.modelCount, s.error ?? null]);
}
console.log(JSON.stringify(out));
`
      );
      expect(res).toEqual([
        [true, 3, "offline"],
        [true, 3, "HTTP 503 Service Unavailable"],
        [true, 3, "the reply is not JSON"],
        [true, 3, "the reply is not the models.dev catalog"],
        [true, 4, null],
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a ttlMs that is not a number of milliseconds above 0, and saves nothing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-cat-"));
    try {
      writeCache(dir, 1000, 3_600_000);
      const res = await inSubprocess(
        dir,
        `
import { refreshModelCatalog } from ${JSON.stringify(SRC_INDEX)};
let calls = 0;
globalThis.fetch = async () => (calls++, new Response(JSON.stringify(${JSON.stringify(catalog())}), { status: 200 }));
const out = [];
for (const ttlMs of [NaN, 0, -5, Infinity, "1h"]) out.push(await refreshModelCatalog({ force: true, ttlMs }).then(() => "ok", (e) => e.name));
console.log(JSON.stringify({ out, calls }));
`
      );
      expect(res).toEqual({ out: ["ValidationError", "ValidationError", "ValidationError", "ValidationError", "ValidationError"], calls: 0 });
      expect(JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")).ttlMs).toBe(3_600_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bun run update-models exits 1 when the download fails, and 0 when it works", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-cat-"));
    try {
      writeCache(dir, Date.now(), 3_600_000);
      // A preload points the catalog at this folder (never the real one) and answers models.dev's request.
      const preload = (body: string) => {
        const file = path.join(dir, "preload.ts");
        fs.writeFileSync(file, `import { setConfigs } from ${JSON.stringify(SRC_INDEX)};\nsetConfigs({ values: { catalog_cache_dir: ${JSON.stringify(dir)} } });\nglobalThis.fetch = async () => { ${body} };\n`);
        return file;
      };
      const run = async (body: string) => {
        const proc = Bun.spawn([process.execPath, "--preload", preload(body), path.resolve(import.meta.dir, "../src/update-models.ts"), "--force"], {
          cwd: dir,
          env: { PATH: process.env["PATH"] ?? "", HOME: dir },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        return { out, err, code };
      };
      const failed = await run(`throw new Error("offline");`);
      expect(failed.code).toBe(1);
      expect(failed.err).toContain("Failed to download the model catalog");
      expect(failed.err).toContain("offline");
      expect(failed.out).not.toContain("Successfully");
      const ok = await run(`return new Response(JSON.stringify(${JSON.stringify(catalog())}), { status: 200 });`);
      expect([ok.code, ok.out.includes("Successfully downloaded")]).toEqual([0, true]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("getModelsForProvider lists a registerModel override instead of the catalog version", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-cat-"));
    try {
      writeCache(dir, Date.now(), 3_600_000);
      const res = await inSubprocess(
        dir,
        `
import { getModelsForProvider, getModelFromCatalog, registerModel } from ${JSON.stringify(SRC_INDEX)};
const base = getModelFromCatalog("google", "gemini-3.5-flash-lite");
registerModel({ ...base, name: "Mine" });
const listed = getModelsForProvider("google").filter((m) => m.id === "gemini-3.5-flash-lite");
console.log(JSON.stringify({ names: listed.map((m) => m.name), lookup: getModelFromCatalog("google", "gemini-3.5-flash-lite").name }));
`
      );
      expect(res).toEqual({ names: ["Mine"], lookup: "Mine" }); // the list and the lookup agree
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("catalog refresh warnings and shard integrity", () => {
  it("emits catalog_refresh_failed when a cold refresh fails and rejects payloads missing a supported provider", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-cat-"));
    try {
      const res = await inSubprocess(
        dir,
        `
import { refreshModelCatalog, telemetryBus } from ${JSON.stringify(SRC_INDEX)};
const events = [];
telemetryBus.onEvent((e) => events.push({ code: e.code, loaded: e.data?.loaded, msg: e.message }));
globalThis.fetch = async () => { throw new Error("offline"); };
await refreshModelCatalog({ force: true });
const partial = {
  google: { models: { "gemini-3.5-flash-lite": { id: "gemini-3.5-flash-lite", name: "G" } } },
  openai: { models: { "gpt-5": { id: "gpt-5", name: "O" } } },
  anthropic: { models: { "claude-sonnet-5-5": { id: "claude-sonnet-5-5", name: "A" } } },
};
globalThis.fetch = async () => new Response(JSON.stringify(partial), { status: 200 });
const rejected = await refreshModelCatalog({ force: true });
console.log(JSON.stringify({ events, error: rejected.error }));
`
      );
      expect(res.events.some((e: { code: string; loaded: boolean }) => e.code === "catalog_refresh_failed" && e.loaded === false)).toBe(true);
      expect(res.error).toContain("openrouter");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits catalog_shard_corrupt when a listed shard cannot be parsed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accel-cat-"));
    try {
      writeCache(dir, Date.now(), 3_600_000);
      fs.writeFileSync(path.join(dir, "google", "models.json"), "{ broken");
      const res = await inSubprocess(
        dir,
        `
import { getModelFromCatalog, telemetryBus } from ${JSON.stringify(SRC_INDEX)};
const codes = [];
telemetryBus.onEvent((e) => codes.push(e.code));
getModelFromCatalog("google", "gemini-3.5-flash-lite");
console.log(JSON.stringify({ codes }));
`
      );
      expect(res.codes).toContain("catalog_shard_corrupt");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("update-models CLI rejects invalid --ttl suffixes and negative values before any download", () => {
    const cli = path.resolve(import.meta.dir, "../src/update-models.ts");
    for (const bad of ["--ttl=24x", "--ttl=-5h", "--ttl=0m", "--ttl=12hfoo", "--ttl=abc"]) {
      const r = Bun.spawnSync(["bun", cli, bad], { stderr: "pipe", stdout: "pipe" });
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.toString()).toContain("Invalid --ttl");
    }
  });
});
