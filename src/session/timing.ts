import type {
  RunTimingTrace,
  SubagentTimingRef,
  ToolAttemptStatus,
  ToolAttemptTiming,
  ToolCallStatus,
  ToolCallTimingTrace,
  TurnTimingTrace,
  WorkTimingTrace,
} from "../types/timing.ts";
import { isRecord } from "../utils/guards.ts";

/** Mutable in-progress timing state for one turn inside the loop. */
export interface TurnTimingDraft {
  turn: number;
  startedAt: number;
  startedMonoMs: number;
  beforeRequestHookMs?: number;
  concurrencyWaitMs?: number;
  providerRequestMs?: number;
  firstByteMs?: number;
  thinkingMs?: number;
  outputMs?: number;
  toolBatchMs?: number;
  onYieldHookMs?: number;
  persistMs?: number;
  tools: ToolCallTimingTrace[];
  subagents: SubagentTimingRef[];
}

/** Mutable in-progress timing collector for one Agent run. */
export interface RunTimingCollector {
  runId?: string;
  sessionId?: string;
  startedAt: number;
  startedMonoMs: number;
  setupMs?: number;
  turns: TurnTimingTrace[];
}

const TOOL_ATTEMPT_STATUSES = new Set<string>(["ok", "error", "timeout", "aborted", "stopped"]);
const TOOL_CALL_STATUSES = new Set<string>([
  "succeeded",
  "failed",
  "timed_out",
  "aborted",
  "blocked",
  "stopped",
  "background_started",
]);
const SUBAGENT_STATUSES = new Set<string>(["running", "completed", "failed", "cancelled"]);

/** High-resolution monotonic clock in milliseconds (falls back to `Date.now()` when `performance.now` is absent). */
export function monotonicNowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

/** Clamps negative or non-finite durations to 0 and rounds to 2 decimal places. */
export function roundDurationMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.round(ms * 100) / 100;
}

/** Elapsed monotonic milliseconds since `startMonoMs`, rounded cleanly. */
export function elapsedSince(startMonoMs: number, endMonoMs?: number): number {
  return roundDurationMs((endMonoMs ?? monotonicNowMs()) - startMonoMs);
}

// Reads a non-negative finite number, or undefined when absent or invalid; in: untrusted JSON, out: rounded ms.
function optMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? roundDurationMs(value) : undefined;
}

// Reads a required non-negative finite number, defaulting to 0; in: untrusted JSON, out: rounded ms.
function reqMs(value: unknown): number {
  return optMs(value) ?? 0;
}

/** Starts a run-level timing collector. */
export function createRunTiming(init?: {
  runId?: string;
  sessionId?: string;
  setupMs?: number;
  startedAt?: number;
  startedMonoMs?: number;
}): RunTimingCollector {
  return {
    ...(init?.runId !== undefined ? { runId: init.runId } : {}),
    ...(init?.sessionId !== undefined ? { sessionId: init.sessionId } : {}),
    startedAt: init?.startedAt ?? Date.now(),
    startedMonoMs: init?.startedMonoMs ?? monotonicNowMs(),
    ...(init?.setupMs !== undefined ? { setupMs: roundDurationMs(init.setupMs) } : {}),
    turns: [],
  };
}

/** Starts a mutable timing draft for one 1-based turn. */
export function beginTurnTiming(turn: number, now?: { wallMs?: number; monoMs?: number }): TurnTimingDraft {
  return {
    turn,
    startedAt: now?.wallMs ?? Date.now(),
    startedMonoMs: now?.monoMs ?? monotonicNowMs(),
    tools: [],
    subagents: [],
  };
}

/** Freezes a turn draft into a JSON-safe {@link TurnTimingTrace}. */
export function finalizeTurnTiming(
  draft: TurnTimingDraft,
  end?: { wallMs?: number; monoMs?: number }
): TurnTimingTrace {
  const endedAt = end?.wallMs ?? Date.now();
  const durationMs = elapsedSince(draft.startedMonoMs, end?.monoMs);
  return {
    turn: draft.turn,
    startedAt: draft.startedAt,
    endedAt,
    durationMs,
    ...(draft.beforeRequestHookMs !== undefined
      ? { beforeRequestHookMs: roundDurationMs(draft.beforeRequestHookMs) }
      : {}),
    ...(draft.concurrencyWaitMs !== undefined ? { concurrencyWaitMs: roundDurationMs(draft.concurrencyWaitMs) } : {}),
    ...(draft.providerRequestMs !== undefined ? { providerRequestMs: roundDurationMs(draft.providerRequestMs) } : {}),
    ...(draft.firstByteMs !== undefined ? { firstByteMs: roundDurationMs(draft.firstByteMs) } : {}),
    ...(draft.thinkingMs !== undefined ? { thinkingMs: roundDurationMs(draft.thinkingMs) } : {}),
    ...(draft.outputMs !== undefined ? { outputMs: roundDurationMs(draft.outputMs) } : {}),
    ...(draft.toolBatchMs !== undefined ? { toolBatchMs: roundDurationMs(draft.toolBatchMs) } : {}),
    ...(draft.onYieldHookMs !== undefined ? { onYieldHookMs: roundDurationMs(draft.onYieldHookMs) } : {}),
    ...(draft.persistMs !== undefined ? { persistMs: roundDurationMs(draft.persistMs) } : {}),
    tools: draft.tools.slice(),
    subagents: draft.subagents.slice(),
  };
}

/** Appends a finalized turn trace to the run collector. */
export function recordTurnTiming(collector: RunTimingCollector, turn: TurnTimingTrace): void {
  collector.turns.push(turn);
}

// Sums hook durations inside one turn (request hook, yield hook, and per-tool before/after hooks); in: TurnTimingTrace, out: ms.
function sumTurnHookMs(turn: TurnTimingTrace): number {
  let total = (turn.beforeRequestHookMs ?? 0) + (turn.onYieldHookMs ?? 0);
  for (const t of turn.tools) {
    total += (t.beforeToolHookMs ?? 0) + (t.afterToolHookMs ?? 0);
  }
  return total;
}

/** Computes aggregate totals over all recorded turns and returns the final {@link RunTimingTrace}. */
export function finalizeRunTiming(
  collector: RunTimingCollector,
  end?: { wallMs?: number; monoMs?: number }
): RunTimingTrace {
  const endedAt = end?.wallMs ?? Date.now();
  const durationMs = elapsedSince(collector.startedMonoMs, end?.monoMs);
  let totalLlmMs = 0;
  let totalConcurrencyWaitMs = 0;
  let totalFirstByteMs = 0;
  let totalThinkingMs = 0;
  let totalOutputMs = 0;
  let totalToolsMs = 0;
  let totalSubagentsMs = 0;
  let totalHookMs = 0;
  let totalPersistMs = 0;

  for (const turn of collector.turns) {
    totalLlmMs += turn.providerRequestMs ?? 0;
    totalConcurrencyWaitMs += turn.concurrencyWaitMs ?? 0;
    totalFirstByteMs += turn.firstByteMs ?? 0;
    totalThinkingMs += turn.thinkingMs ?? 0;
    totalOutputMs += turn.outputMs ?? 0;
    totalToolsMs += turn.toolBatchMs ?? 0;
    totalHookMs += sumTurnHookMs(turn);
    totalPersistMs += turn.persistMs ?? 0;
    for (const sub of turn.subagents) {
      totalSubagentsMs += sub.durationMs ?? sub.launchDurationMs;
    }
  }

  return {
    ...(collector.runId !== undefined ? { runId: collector.runId } : {}),
    ...(collector.sessionId !== undefined ? { sessionId: collector.sessionId } : {}),
    startedAt: collector.startedAt,
    endedAt,
    durationMs,
    ...(collector.setupMs !== undefined ? { setupMs: roundDurationMs(collector.setupMs) } : {}),
    totalLlmMs: roundDurationMs(totalLlmMs),
    totalConcurrencyWaitMs: roundDurationMs(totalConcurrencyWaitMs),
    totalFirstByteMs: roundDurationMs(totalFirstByteMs),
    totalThinkingMs: roundDurationMs(totalThinkingMs),
    totalOutputMs: roundDurationMs(totalOutputMs),
    totalToolsMs: roundDurationMs(totalToolsMs),
    totalSubagentsMs: roundDurationMs(totalSubagentsMs),
    totalHookMs: roundDurationMs(totalHookMs),
    totalPersistMs: roundDurationMs(totalPersistMs),
    turns: collector.turns.slice(),
  };
}

// Recomputes run aggregates from a list of finalized turns without changing wall-clock bounds (the run's `work` is carried over as it is); in: turns + base trace, out: RunTimingTrace.
export function summarizeRunTiming(
  turns: TurnTimingTrace[],
  base: {
    runId?: string;
    sessionId?: string;
    startedAt: number;
    endedAt: number;
    durationMs: number;
    setupMs?: number;
    work?: WorkTimingTrace;
  }
): RunTimingTrace {
  const collector = createRunTiming({
    runId: base.runId,
    sessionId: base.sessionId,
    setupMs: base.setupMs,
    startedAt: base.startedAt,
    startedMonoMs: 0,
  });
  for (const t of turns) collector.turns.push(t);
  const timing = finalizeRunTiming(collector, { wallMs: base.endedAt, monoMs: base.durationMs });
  return base.work ? { ...timing, work: base.work } : timing;
}

/** The wall-clock bounds of one run, as a piece of work sees it (`startedAt` is when its prompt arrived). */
export interface WorkRun {
  id: string;
  startedAt: number;
  endedAt: number;
}

/**
 * Adds one run to a piece of work and, when `closes`, ends the work at the run's end. `prev` is the work BEFORE this
 * run (unset, or already ended, when the run starts new work), never changed, so the same run can be worked out again
 * (a retried run) from the same `prev`; in: the run's own bounds from the Agent, out: the `work` that run's timing carries.
 */
export function extendWorkTiming(prev: WorkTimingTrace | undefined, run: WorkRun, closes: boolean): WorkTimingTrace {
  const open = prev && prev.endedAt === undefined ? prev : undefined;
  const work: WorkTimingTrace = {
    id: open?.id ?? run.id,
    startedAt: open?.startedAt ?? run.startedAt,
    activeMs: roundDurationMs((open?.activeMs ?? 0) + Math.max(0, run.endedAt - run.startedAt)),
    runs: (open?.runs ?? 0) + 1,
  };
  return closes ? closeWorkTiming(work, run.endedAt) : work;
}

/** Ends a piece of work at `endedAt` (never before it started), fixing `durationMs` and `waitingMs`; one that already ended comes back as it is. */
export function closeWorkTiming(work: WorkTimingTrace, endedAt: number): WorkTimingTrace {
  if (work.endedAt !== undefined) return work;
  const end = Math.max(endedAt, work.startedAt);
  const durationMs = roundDurationMs(end - work.startedAt);
  return { ...work, endedAt: end, durationMs, waitingMs: roundDurationMs(durationMs - work.activeMs) };
}

/** Defensively parses a persisted {@link WorkTimingTrace}: an ended one gets its `durationMs` and `waitingMs` worked out again, so a hand-edited file cannot contradict itself; undefined when invalid. */
export function readWorkTiming(raw: unknown): WorkTimingTrace | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string" || raw.id === "") return undefined;
  const startedAt = optMs(raw.startedAt);
  if (startedAt === undefined) return undefined;
  const runs = typeof raw.runs === "number" && Number.isFinite(raw.runs) ? Math.max(1, Math.floor(raw.runs)) : 1;
  const work: WorkTimingTrace = { id: raw.id, startedAt, activeMs: reqMs(raw.activeMs), runs };
  const endedAt = optMs(raw.endedAt);
  return endedAt === undefined ? work : closeWorkTiming(work, endedAt);
}

// Reads one persisted tool attempt safely; in: raw entry, out: ToolAttemptTiming or undefined.
function readAttempt(raw: unknown): ToolAttemptTiming | undefined {
  if (!isRecord(raw) || typeof raw.attempt !== "number" || !Number.isFinite(raw.attempt)) return undefined;
  const status = typeof raw.status === "string" && TOOL_ATTEMPT_STATUSES.has(raw.status) ? raw.status : "error";
  return {
    attempt: Math.max(1, Math.floor(raw.attempt)),
    startedAt: reqMs(raw.startedAt),
    durationMs: reqMs(raw.durationMs),
    status: status as ToolAttemptStatus,
  };
}

// Reads one persisted tool call timing trace safely; in: raw entry, out: ToolCallTimingTrace or undefined.
function readToolTiming(raw: unknown): ToolCallTimingTrace | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.name !== "string") return undefined;
  const status = typeof raw.status === "string" && TOOL_CALL_STATUSES.has(raw.status) ? raw.status : "failed";
  const attempts: ToolAttemptTiming[] = [];
  if (Array.isArray(raw.attempts)) {
    for (const a of raw.attempts) {
      const parsed = readAttempt(a);
      if (parsed) attempts.push(parsed);
    }
  }
  const beforeToolHookMs = optMs(raw.beforeToolHookMs);
  const concurrencyWaitMs = optMs(raw.concurrencyWaitMs);
  const afterToolHookMs = optMs(raw.afterToolHookMs);
  return {
    id: raw.id,
    name: raw.name,
    startedAt: reqMs(raw.startedAt),
    endedAt: reqMs(raw.endedAt),
    durationMs: reqMs(raw.durationMs),
    ...(beforeToolHookMs !== undefined ? { beforeToolHookMs } : {}),
    ...(concurrencyWaitMs !== undefined ? { concurrencyWaitMs } : {}),
    ...(afterToolHookMs !== undefined ? { afterToolHookMs } : {}),
    attempts,
    status: status as ToolCallStatus,
    ...(typeof raw.backgroundTaskId === "string" ? { backgroundTaskId: raw.backgroundTaskId } : {}),
  };
}

// Reads one persisted sub-agent timing reference safely; in: raw entry, out: SubagentTimingRef or undefined.
function readSubagentTiming(raw: unknown): SubagentTimingRef | undefined {
  if (!isRecord(raw) || typeof raw.workerId !== "string" || typeof raw.name !== "string") return undefined;
  const status = typeof raw.status === "string" && SUBAGENT_STATUSES.has(raw.status) ? raw.status : "running";
  const endedAt = optMs(raw.endedAt);
  const durationMs = optMs(raw.durationMs);
  const thinkingMs = optMs(raw.thinkingMs);
  const outputMs = optMs(raw.outputMs);
  const toolsMs = optMs(raw.toolsMs);
  return {
    workerId: raw.workerId,
    ...(typeof raw.taskId === "string" ? { taskId: raw.taskId } : {}),
    name: raw.name,
    startedAt: reqMs(raw.startedAt),
    ...(endedAt !== undefined ? { endedAt } : {}),
    launchDurationMs: reqMs(raw.launchDurationMs),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(thinkingMs !== undefined ? { thinkingMs } : {}),
    ...(outputMs !== undefined ? { outputMs } : {}),
    ...(toolsMs !== undefined ? { toolsMs } : {}),
    status: status as SubagentTimingRef["status"],
  };
}

/** Defensively parses a persisted {@link TurnTimingTrace}, returning undefined when invalid. */
export function readTurnTiming(raw: unknown): TurnTimingTrace | undefined {
  if (!isRecord(raw) || typeof raw.turn !== "number" || !Number.isFinite(raw.turn)) return undefined;
  const tools: ToolCallTimingTrace[] = [];
  if (Array.isArray(raw.tools)) {
    for (const t of raw.tools) {
      const parsed = readToolTiming(t);
      if (parsed) tools.push(parsed);
    }
  }
  const subagents: SubagentTimingRef[] = [];
  if (Array.isArray(raw.subagents)) {
    for (const s of raw.subagents) {
      const parsed = readSubagentTiming(s);
      if (parsed) subagents.push(parsed);
    }
  }
  const beforeRequestHookMs = optMs(raw.beforeRequestHookMs);
  const concurrencyWaitMs = optMs(raw.concurrencyWaitMs);
  const providerRequestMs = optMs(raw.providerRequestMs);
  const firstByteMs = optMs(raw.firstByteMs);
  const thinkingMs = optMs(raw.thinkingMs);
  const outputMs = optMs(raw.outputMs);
  const toolBatchMs = optMs(raw.toolBatchMs);
  const onYieldHookMs = optMs(raw.onYieldHookMs);
  const persistMs = optMs(raw.persistMs);
  return {
    turn: Math.max(1, Math.floor(raw.turn)),
    startedAt: reqMs(raw.startedAt),
    endedAt: reqMs(raw.endedAt),
    durationMs: reqMs(raw.durationMs),
    ...(beforeRequestHookMs !== undefined ? { beforeRequestHookMs } : {}),
    ...(concurrencyWaitMs !== undefined ? { concurrencyWaitMs } : {}),
    ...(providerRequestMs !== undefined ? { providerRequestMs } : {}),
    ...(firstByteMs !== undefined ? { firstByteMs } : {}),
    ...(thinkingMs !== undefined ? { thinkingMs } : {}),
    ...(outputMs !== undefined ? { outputMs } : {}),
    ...(toolBatchMs !== undefined ? { toolBatchMs } : {}),
    ...(onYieldHookMs !== undefined ? { onYieldHookMs } : {}),
    ...(persistMs !== undefined ? { persistMs } : {}),
    tools,
    subagents,
  };
}

/** Defensively parses a persisted {@link RunTimingTrace}, returning undefined when invalid. */
export function readRunTiming(raw: unknown): RunTimingTrace | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.turns)) return undefined;
  const turns: TurnTimingTrace[] = [];
  for (const t of raw.turns) {
    const parsed = readTurnTiming(t);
    if (parsed) turns.push(parsed);
  }
  const setupMs = optMs(raw.setupMs);
  const work = readWorkTiming(raw.work);
  return summarizeRunTiming(turns, {
    ...(typeof raw.runId === "string" ? { runId: raw.runId } : {}),
    ...(typeof raw.sessionId === "string" ? { sessionId: raw.sessionId } : {}),
    startedAt: reqMs(raw.startedAt),
    endedAt: reqMs(raw.endedAt),
    durationMs: reqMs(raw.durationMs),
    ...(setupMs !== undefined ? { setupMs } : {}),
    ...(work ? { work } : {}),
  });
}
