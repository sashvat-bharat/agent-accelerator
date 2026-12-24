import * as fs from "node:fs";
import * as path from "node:path";
import { telemetryBus } from "../telemetry.ts";
import type {
  BackgroundTaskKind,
  BackgroundTaskRecord,
  BackgroundTaskResult,
  BackgroundTaskStatus,
  BackgroundTaskSteer,
} from "../types/background.ts";
import { SecurityPolicyError, ValidationError } from "../types/errors.ts";
import type { SubAgentExecutionMetadata } from "../types/response.ts";
import type { RunTimingTrace } from "../types/timing.ts";
import { readWithBackup, writeFileDurable } from "../utils/durable.ts";
import { isRecord } from "../utils/guards.ts";
import { sessionDirFor } from "./store.ts";
import { readRunTiming } from "./timing.ts";

/** Folder inside a session directory that holds durable background task files. */
export const BACKGROUND_DIR = "background";

const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STATUSES = new Set<string>(["running", "completed", "failed", "delivered", "cancelled"]);
const KINDS = new Set<string>(["dynamic", "fixed", "tool"]);

/** Initial fields required to register a new durable background task record. */
export interface BackgroundTaskCreate {
  id: string;
  kind: BackgroundTaskKind;
  workerId: string;
  workerName: string;
  workerSessionId: string;
  task: string;
  callId?: string;
  parentRunId?: string;
  sessionId?: string;
  priorRunId?: string;
  instructions?: string;
  tools?: readonly string[];
  wake?: boolean;
  startedAt?: number;
  timing?: RunTimingTrace;
}

/** Validates a background task id against safe path and filename grammar. */
export function assertValidBackgroundTaskId(taskId: string): void {
  if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId)) {
    throw new ValidationError(
      `[Agent Accelerator] Invalid background task id "${taskId}": must match ${TASK_ID_PATTERN.source}`
    );
  }
}

/** Returns `<sessionDir>/background` after resolving the parent session directory. */
export function backgroundDirPath(sessionDir: string): string {
  return path.join(path.resolve(sessionDir), BACKGROUND_DIR);
}

// Resolves `<sessionDir>/background/<taskId>.json` and enforces strict folder containment; in: dir + id, out: file path.
function resolveTaskFile(dir: string, taskId: string): string {
  assertValidBackgroundTaskId(taskId);
  const base = path.resolve(dir);
  const file = path.resolve(base, `${taskId}.json`);
  const rel = path.relative(base, file);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel !== `${taskId}.json`) {
    throw new SecurityPolicyError(`[Agent Accelerator] Background task path escapes folder: ${taskId}`);
  }
  return file;
}

// Validates and clones a steer entry list; in: raw JSON array, out: cloned steers or null when invalid.
function readSteers(raw: unknown): BackgroundTaskSteer[] | null {
  if (!Array.isArray(raw)) return null;
  const out: BackgroundTaskSteer[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.text !== "string") return null;
    if (typeof item.at !== "number" || !Number.isFinite(item.at)) return null;
    out.push({ text: item.text, at: item.at });
  }
  return out;
}

// Validates and clones a task result object; in: raw JSON field, out: cloned result or null when invalid.
function readResult(raw: unknown): BackgroundTaskResult | null {
  if (!isRecord(raw) || typeof raw.text !== "string") return null;
  if (raw.metadata === undefined) return { text: raw.text };
  if (!isRecord(raw.metadata)) return null;
  const m = raw.metadata;
  if (
    typeof m.name !== "string" ||
    typeof m.task !== "string" ||
    typeof m.model !== "string" ||
    typeof m.provider !== "string" ||
    typeof m.durationMs !== "number" ||
    !Number.isFinite(m.durationMs) ||
    typeof m.turns !== "number" ||
    !Number.isFinite(m.turns) ||
    !isRecord(m.usage)
  ) {
    return null;
  }
  // why: validated core SubAgentExecutionMetadata shape above before narrowing from unknown.
  return { text: raw.text, metadata: structuredClone(m) as unknown as SubAgentExecutionMetadata };
}

// Validates a string array field; in: raw JSON value, out: copied array or null when invalid.
function readStringList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}

/** Parses and validates a persisted background task JSON payload, returning `null` when corrupt. */
export function parseBackgroundTask(raw: string): BackgroundTaskRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null;
  if (typeof parsed.id !== "string" || !TASK_ID_PATTERN.test(parsed.id)) return null;
  if (typeof parsed.kind !== "string" || !KINDS.has(parsed.kind)) return null;
  if (typeof parsed.workerId !== "string" || !parsed.workerId) return null;
  if (typeof parsed.workerName !== "string" || !parsed.workerName) return null;
  if (typeof parsed.workerSessionId !== "string" || !parsed.workerSessionId) return null;
  if (typeof parsed.task !== "string") return null;
  if (typeof parsed.status !== "string" || !STATUSES.has(parsed.status)) return null;
  if (typeof parsed.startedAt !== "number" || !Number.isFinite(parsed.startedAt)) return null;
  if (typeof parsed.updatedAt !== "number" || !Number.isFinite(parsed.updatedAt)) return null;

  const steers = readSteers(parsed.steers);
  if (!steers) return null;

  if (parsed.callId !== undefined && typeof parsed.callId !== "string") return null;
  if (parsed.parentRunId !== undefined && typeof parsed.parentRunId !== "string") return null;
  if (parsed.sessionId !== undefined && typeof parsed.sessionId !== "string") return null;
  if (parsed.priorRunId !== undefined && typeof parsed.priorRunId !== "string") return null;
  if (parsed.instructions !== undefined && typeof parsed.instructions !== "string") return null;
  if (parsed.wake !== undefined && typeof parsed.wake !== "boolean") return null;
  if (parsed.error !== undefined && typeof parsed.error !== "string") return null;
  if (parsed.finishedAt !== undefined && (typeof parsed.finishedAt !== "number" || !Number.isFinite(parsed.finishedAt)))
    return null;
  if (
    parsed.deliveredAt !== undefined &&
    (typeof parsed.deliveredAt !== "number" || !Number.isFinite(parsed.deliveredAt))
  ) {
    return null;
  }

  let tools: string[] | undefined;
  if (parsed.tools !== undefined) {
    const validTools = readStringList(parsed.tools);
    if (!validTools) return null;
    tools = validTools;
  }

  let result: BackgroundTaskResult | undefined;
  if (parsed.result !== undefined) {
    const validResult = readResult(parsed.result);
    if (!validResult) return null;
    result = validResult;
  }

  let timing: RunTimingTrace | undefined;
  if (parsed.timing !== undefined) {
    const validTiming = readRunTiming(parsed.timing);
    if (!validTiming) return null;
    timing = validTiming;
  }

  const record: BackgroundTaskRecord = {
    version: 1,
    id: parsed.id,
    kind: parsed.kind as BackgroundTaskKind,
    workerId: parsed.workerId,
    workerName: parsed.workerName,
    workerSessionId: parsed.workerSessionId,
    task: parsed.task,
    status: parsed.status as BackgroundTaskStatus,
    steers,
    startedAt: parsed.startedAt,
    updatedAt: parsed.updatedAt,
  };
  if (parsed.callId !== undefined) record.callId = parsed.callId;
  if (parsed.parentRunId !== undefined) record.parentRunId = parsed.parentRunId;
  if (parsed.sessionId !== undefined) record.sessionId = parsed.sessionId;
  if (parsed.priorRunId !== undefined) record.priorRunId = parsed.priorRunId;
  if (parsed.instructions !== undefined) record.instructions = parsed.instructions;
  if (tools !== undefined) record.tools = tools;
  if (parsed.wake !== undefined) record.wake = parsed.wake;
  if (parsed.finishedAt !== undefined) record.finishedAt = parsed.finishedAt;
  if (parsed.deliveredAt !== undefined) record.deliveredAt = parsed.deliveredAt;
  if (result !== undefined) record.result = result;
  if (parsed.error !== undefined) record.error = parsed.error;
  if (timing !== undefined) record.timing = timing;
  return record;
}

// Moves a corrupt task file aside as `*.corrupt-<ts>`, optionally restores a valid `.bak`, and warns once; in: file + taskId + backup text, out: quarantined disk state.
function quarantineCorruptTask(file: string, taskId: string, restoredText?: string): void {
  const moved = `${file}.corrupt-${Date.now()}`;
  try {
    fs.renameSync(file, moved);
  } catch {
    // why: quarantine is best-effort; caller still handles missing/restored state cleanly.
  }
  if (restoredText !== undefined) {
    try {
      writeFileDurable(file, restoredText, { backup: false });
    } catch {
      // why: restored in-memory record is still returned even if disk rewrite fails.
    }
  }
  telemetryBus.emitWarning(
    "session.background_corrupt",
    `[Agent Accelerator] Background task ${taskId} was corrupt; moved to ${path.basename(moved)} and ${restoredText !== undefined ? "restored from backup" : "ignored"}.`,
    { taskId, file: moved, restored: restoredText !== undefined }
  );
}

// Clones and validates an optional run timing trace before persistence; in: timing input, out: normalized trace or throws.
function normalizeTiming(timing: RunTimingTrace): RunTimingTrace {
  const valid = readRunTiming(timing);
  if (!valid) throw new ValidationError("[Agent Accelerator] Invalid run timing trace.");
  return valid;
}

/** Durable per-session store for `<session>/background/<taskId>.json` records. */
export class BackgroundTaskStore {
  public readonly dir: string;

  /** Creates a store rooted at `<sessionDir>/background`. */
  constructor(sessionDir: string) {
    this.dir = backgroundDirPath(sessionDir);
  }

  /** Creates a store for `(rootDir, sessionId)` using the validated session directory layout. */
  public static forSession(rootDir: string, sessionId: string): BackgroundTaskStore {
    return new BackgroundTaskStore(sessionDirFor(rootDir, sessionId));
  }

  /** Reads one task record, falling back to `.bak` and quarantining corrupt primary files. */
  public get(taskId: string): BackgroundTaskRecord | null {
    const file = resolveTaskFile(this.dir, taskId);
    const read = readWithBackup(file, (text) => {
      const rec = parseBackgroundTask(text);
      return rec !== null && rec.id === taskId;
    });
    if (!read) return null;
    const parsed = parseBackgroundTask(read.text);
    const valid = parsed !== null && parsed.id === taskId ? parsed : null;
    if (!valid) {
      quarantineCorruptTask(file, taskId);
      return null;
    }
    if (read.fromBackup) {
      quarantineCorruptTask(file, taskId, read.text);
    }
    return valid;
  }

  /** Lists all valid background task records in `startedAt` then `id` order. */
  public list(): BackgroundTaskRecord[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const records: BackgroundTaskRecord[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const taskId = entry.name.slice(0, -".json".length);
      if (!TASK_ID_PATTERN.test(taskId)) continue;
      const rec = this.get(taskId);
      if (rec) records.push(rec);
    }
    return records.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  }

  /** Lists background task records whose status matches any entry in `statuses`. */
  public listByStatus(statuses: readonly BackgroundTaskStatus[]): BackgroundTaskRecord[] {
    const allowed = new Set<BackgroundTaskStatus>(statuses);
    return this.list().filter((r) => allowed.has(r.status));
  }

  /** Lists background tasks currently in `"running"` state. */
  public listActive(): BackgroundTaskRecord[] {
    return this.listByStatus(["running"]);
  }

  /** Lists finished (`"completed"` or `"failed"`) background tasks that have not been marked delivered yet. */
  public listUndelivered(): BackgroundTaskRecord[] {
    return this.listByStatus(["completed", "failed"]);
  }

  /** Creates a new durable `"running"` background task record, throwing if `init.id` already exists. */
  public create(init: BackgroundTaskCreate): BackgroundTaskRecord {
    assertValidBackgroundTaskId(init.id);
    if (this.get(init.id) !== null) {
      throw new ValidationError(`[Agent Accelerator] Background task "${init.id}" already exists.`);
    }
    const now = init.startedAt ?? Date.now();
    const record: BackgroundTaskRecord = {
      version: 1,
      id: init.id,
      kind: init.kind,
      workerId: init.workerId,
      workerName: init.workerName,
      workerSessionId: init.workerSessionId,
      task: init.task,
      status: "running",
      steers: [],
      startedAt: now,
      updatedAt: now,
    };
    if (init.callId !== undefined) record.callId = init.callId;
    if (init.parentRunId !== undefined) record.parentRunId = init.parentRunId;
    if (init.sessionId !== undefined) record.sessionId = init.sessionId;
    if (init.priorRunId !== undefined) record.priorRunId = init.priorRunId;
    if (init.instructions !== undefined) record.instructions = init.instructions;
    if (init.tools !== undefined) record.tools = [...init.tools];
    if (init.wake !== undefined) record.wake = init.wake;
    if (init.timing !== undefined) record.timing = normalizeTiming(init.timing);
    return this.writeRecord(record);
  }

  /** Appends a mid-run steer instruction to an active `"running"` background task and persists it durably. */
  public appendSteer(taskId: string, text: string, at: number = Date.now()): BackgroundTaskRecord {
    return this.mutate(taskId, (rec) => {
      if (rec.status !== "running") {
        throw new ValidationError(
          `[Agent Accelerator] Cannot steer background task "${taskId}" in status "${rec.status}".`
        );
      }
      rec.steers.push({ text, at });
      rec.updatedAt = Math.max(rec.updatedAt, at);
      return rec;
    });
  }

  /** Marks a task `"completed"` with its result payload and optional final timing trace. */
  public markCompleted(
    taskId: string,
    result: BackgroundTaskResult,
    opts?: { finishedAt?: number; timing?: RunTimingTrace }
  ): BackgroundTaskRecord {
    return this.mutate(taskId, (rec) => {
      if (rec.status !== "running") {
        throw new ValidationError(
          `[Agent Accelerator] Cannot mark background task "${taskId}" completed from status "${rec.status}".`
        );
      }
      const at = opts?.finishedAt ?? Date.now();
      rec.status = "completed";
      rec.result = structuredClone(result);
      rec.error = undefined;
      rec.finishedAt = at;
      rec.updatedAt = Math.max(rec.updatedAt, at);
      if (opts?.timing !== undefined) rec.timing = normalizeTiming(opts.timing);
      return rec;
    });
  }

  /** Marks a task `"failed"` with an error message and optional partial result or timing trace. */
  public markFailed(
    taskId: string,
    error: string,
    opts?: { finishedAt?: number; result?: BackgroundTaskResult; timing?: RunTimingTrace }
  ): BackgroundTaskRecord {
    return this.mutate(taskId, (rec) => {
      if (rec.status !== "running") {
        throw new ValidationError(
          `[Agent Accelerator] Cannot mark background task "${taskId}" failed from status "${rec.status}".`
        );
      }
      const at = opts?.finishedAt ?? Date.now();
      rec.status = "failed";
      rec.error = error;
      if (opts?.result !== undefined) rec.result = structuredClone(opts.result);
      rec.finishedAt = at;
      rec.updatedAt = Math.max(rec.updatedAt, at);
      if (opts?.timing !== undefined) rec.timing = normalizeTiming(opts.timing);
      return rec;
    });
  }

  /** Marks a finished (`"completed"` or `"failed"`) task as `"delivered"` to the parent agent (idempotent). */
  public markDelivered(taskId: string, deliveredAt: number = Date.now()): BackgroundTaskRecord {
    return this.mutate(taskId, (rec) => {
      if (rec.status === "delivered") return rec;
      if (rec.status !== "completed" && rec.status !== "failed") {
        throw new ValidationError(
          `[Agent Accelerator] Cannot mark background task "${taskId}" delivered from status "${rec.status}".`
        );
      }
      rec.status = "delivered";
      rec.deliveredAt = deliveredAt;
      rec.updatedAt = Math.max(rec.updatedAt, deliveredAt);
      return rec;
    });
  }

  /** Marks an active or finished undelivered task as `"cancelled"` (idempotent if already cancelled). */
  public markCancelled(
    taskId: string,
    opts?: { finishedAt?: number; error?: string; timing?: RunTimingTrace }
  ): BackgroundTaskRecord {
    return this.mutate(taskId, (rec) => {
      if (rec.status === "cancelled") return rec;
      if (rec.status === "delivered") {
        throw new ValidationError(`[Agent Accelerator] Cannot cancel background task "${taskId}" after delivery.`);
      }
      const at = opts?.finishedAt ?? Date.now();
      rec.status = "cancelled";
      if (opts?.error !== undefined) rec.error = opts.error;
      rec.finishedAt = rec.finishedAt ?? at;
      rec.updatedAt = Math.max(rec.updatedAt, at);
      if (opts?.timing !== undefined) rec.timing = normalizeTiming(opts.timing);
      return rec;
    });
  }

  /** Updates the persisted run timing trace for an existing background task without changing status. */
  public setTiming(taskId: string, timing: RunTimingTrace, updatedAt: number = Date.now()): BackgroundTaskRecord {
    return this.mutate(taskId, (rec) => {
      rec.timing = normalizeTiming(timing);
      rec.updatedAt = Math.max(rec.updatedAt, updatedAt);
      return rec;
    });
  }

  /** Removes a task's primary and `.bak` files from disk, returning true if anything was removed. */
  public remove(taskId: string): boolean {
    const file = resolveTaskFile(this.dir, taskId);
    let removed = false;
    for (const candidate of [file, `${file}.bak`]) {
      try {
        if (fs.existsSync(candidate)) {
          fs.rmSync(candidate, { force: true });
          removed = true;
        }
      } catch {
        // why: removal errors are non-fatal for cleanup callers.
      }
    }
    return removed;
  }

  // Loads an existing record, applies `fn`, and writes the result durably; in: id + mutator, out: saved record.
  private mutate(taskId: string, fn: (rec: BackgroundTaskRecord) => BackgroundTaskRecord): BackgroundTaskRecord {
    const current = this.get(taskId);
    if (!current) {
      throw new ValidationError(`[Agent Accelerator] Unknown background task "${taskId}".`);
    }
    return this.writeRecord(fn(current));
  }

  // Validates and durably writes one background task record with `.bak` backup; in: record, out: cloned written record.
  private writeRecord(record: BackgroundTaskRecord): BackgroundTaskRecord {
    const file = resolveTaskFile(this.dir, record.id);
    const cloned = structuredClone(record);
    writeFileDurable(file, JSON.stringify(cloned, null, 2) + "\n");
    return cloned;
  }
}

/** Writes a task's record. A write that fails (disk full, a record damaged, deleted or already final) is reported on the bus and to `onError`, and costs only the record. */
export function writeTaskRecord(
  taskId: string,
  write: () => BackgroundTaskRecord | undefined,
  onError?: (error: unknown) => void
): BackgroundTaskRecord | undefined {
  try {
    return write();
  } catch (err) {
    telemetryBus.emitWarning(
      "session.background_write_failed",
      `[Agent Accelerator] Could not save the record of background task "${taskId}": ${err instanceof Error ? err.message : String(err)}`,
      { taskId }
    );
    try {
      onError?.(err);
    } catch {
      // why: your `onPersistError` callback must never break the run.
    }
    return undefined;
  }
}
