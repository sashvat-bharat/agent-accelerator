/**
 * Per-subagent trace files under `<sessionDir>/subagents/<file>.json`. Keeps `session.json` and `journal.ndjson` clean
 * when a session spawns many sub-agents while preserving each worker's turns and steps durably across restarts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { SecurityPolicyError } from "../types/errors.ts";
import { writeFileDurable } from "../utils/durable.ts";
import { isRecord } from "../utils/guards.ts";
import type { PersistedSubAgentTrace } from "./store.ts";

/** Folder inside a session directory that holds per-subagent trace JSON files. */
export const SUBAGENTS_DIR = "subagents";

const SAFE_SLUG = /[^a-z0-9-]+/g;

// Normalizes a worker name into a safe filename slug; in: trace name, out: lowercase hyphenated slug.
function slugifyName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(SAFE_SLUG, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 48) || "subagent";
}

// Validates a resolved trace file stays directly inside `<sessionDir>/subagents/`; in: base dir + filename, out: safe path.
function safeTracePath(dir: string, fileName: string): string {
  const base = path.resolve(dir);
  const full = path.resolve(base, fileName);
  const rel = path.relative(base, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new SecurityPolicyError(`[Agent Accelerator] Subagent trace path escapes folder: ${fileName}`);
  }
  return full;
}

/** Returns `<sessionDir>/subagents` for a resolved session directory. */
export function subagentsDirPath(sessionDir: string): string {
  return path.join(path.resolve(sessionDir), SUBAGENTS_DIR);
}

/** Builds the stable filename `<name>-<trackingId>.json` for one sub-agent trace. */
export function subagentTraceFileName(trace: Pick<PersistedSubAgentTrace, "name" | "trackingId">): string {
  const id = trace.trackingId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  if (!id) throw new SecurityPolicyError("[Agent Accelerator] Invalid subagent trackingId for filename.");
  const slug = slugifyName(trace.name || "subagent");
  return `${slug}-${id}.json`;
}

// Validates the minimal shape of a persisted subagent trace loaded from disk; in: parsed JSON, out: trace or null.
function parseTraceRecord(raw: unknown): PersistedSubAgentTrace | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.trackingId !== "string" || !raw.trackingId) return null;
  if (typeof raw.name !== "string") return null;
  if (raw.status !== "running" && raw.status !== "done" && raw.status !== "error") return null;
  if (!Array.isArray(raw.steps)) return null;
  return raw as unknown as PersistedSubAgentTrace;
}

/** Writes one sub-agent trace durably to `<sessionDir>/subagents/<name>-<trackingId>.json`. */
export function writeSubAgentTrace(sessionDir: string, trace: PersistedSubAgentTrace): string {
  const dir = subagentsDirPath(sessionDir);
  const fileName = subagentTraceFileName(trace);
  const target = safeTracePath(dir, fileName);
  writeFileDurable(target, JSON.stringify(trace, null, 2) + "\n", { backup: false });
  return target;
}

/** Writes every trace in `traces` to `<sessionDir>/subagents/` (no-op when empty). */
export function saveSubAgentTracesToDir(
  sessionDir: string,
  traces: Readonly<Record<string, PersistedSubAgentTrace>> | undefined
): void {
  if (!traces) return;
  const entries = Object.values(traces);
  if (entries.length === 0) return;
  for (const trace of entries) {
    try {
      writeSubAgentTrace(sessionDir, trace);
    } catch {
      // why: a single malformed or unwritable trace must not break saving the main session.
    }
  }
}

/** Reads one sub-agent trace by its tracking id from `<sessionDir>/subagents/`, or returns `null` if missing/corrupt. */
export function readSubAgentTrace(sessionDir: string, trackingId: string): PersistedSubAgentTrace | null {
  if (!trackingId) return null;
  const dir = subagentsDirPath(sessionDir);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const suffix = `-${trackingId.replace(/[^A-Za-z0-9_-]/g, "")}.json`;
  const match = names.find((f) => f.endsWith(suffix) || f === `${trackingId}.json`);
  if (!match) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(safeTracePath(dir, match), "utf8")) as unknown;
    return parseTraceRecord(raw);
  } catch {
    return null;
  }
}

/** Loads all valid sub-agent trace files from `<sessionDir>/subagents/` keyed by `trackingId`. */
export function loadSubAgentTraces(sessionDir: string): Record<string, PersistedSubAgentTrace> {
  const dir = subagentsDirPath(sessionDir);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return {};
  }
  const out: Record<string, PersistedSubAgentTrace> = {};
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = parseTraceRecord(JSON.parse(fs.readFileSync(safeTracePath(dir, name), "utf8")) as unknown);
      if (parsed) out[parsed.trackingId] = parsed;
    } catch {
      // why: a damaged subagent trace file must never stop the parent session from loading.
    }
  }
  return out;
}
