/**
 * Persistent sub-agent workers. A worker is a plain `Agent` with its own instructions, tools and session: it keeps its
 * conversation, runs asynchronously in the background by default, can be steered mid-turn, messaged again when idle, and
 * saved under `<parent session>/workers/<id>/` plus `<parent session>/background/<taskId>.json`.
 * `agent.workers` is the programmatic API; the `subagents` tool is a thin wrapper over the same functions.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Agent } from "./agent.ts";
import type { BackgroundTaskRecord } from "../types/background.ts";
import type { SubAgentExecutionMetadata } from "../types/response.ts";
import type { Message } from "../types/message.ts";
import { ConfigError, ValidationError } from "../types/errors.ts";
import { writeFileDurable } from "../utils/durable.ts";
import { noop } from "../utils/noop.ts";
import { BackgroundTaskStore, writeTaskRecord } from "../session/background.ts";
import { sessionDirFor, loadSessionDir } from "../session/store.ts";
import { telemetryBus } from "../telemetry.ts";
import { hashSessionPart, newRunId, newTurnId, nowMs } from "../utils/session.ts";
import { buildDynamicWorkerConfig, grantWorkerTools, sanitizeToolName } from "./worker.ts";
import { WorkerRun, savedAnswer } from "./worker-run.ts";
import {
  createChildSessionId,
  createFixedChildSessionId,
  openWorkerTrace,
  chargeBudgetUsage,
  reserveSpawn,
  workerMetadata,
  type WorkerRunResult,
} from "./delegation.ts";
import { finishedTurns, historyUpTo, type Turn } from "./turns.ts";
import { mergeUsage, modelName, readFixedUsage, readUsage, type UsageNode } from "../session/usage.ts";

/** What `spawn` needs to start a worker. */
export interface WorkerSpec {
  /** Short label; the worker's id is this name plus a short suffix. */
  name: string;
  role?: string;
  /** The worker's own system prompt (the parent's is never copied). */
  instructions?: string;
  /** The first assignment. */
  task: string;
  /** Names from the developer's `dynamicSubagents.tools` pool to grant this worker. Unknown names throw. */
  tools?: string[];
  /** `"none"` (default) or a number N: start from a copy of the parent's first N finished turns (see `workers.turns()`). */
  history?: "none" | number;
}

/** One worker as `list()` shows it. */
export interface WorkerInfo {
  id: string;
  name: string;
  role?: string;
  tools: string[];
  /** Whether this entry is a multi-turn `"dynamic"` worker or an active `"fixed"` sub-agent run. */
  kind?: "dynamic" | "fixed";
  /** A background run is in progress on this worker right now. */
  busy: boolean;
  /** Active `<session>/background/<taskId>.json` id while `busy` is true. */
  activeTaskId?: string;
}

/** Input passed by `agentToTool` to launch a fixed `subagents: [...]` worker through the shared background runner. @internal */
export interface FixedWorkerLaunchRequest {
  template: Agent;
  name: string;
  role?: string;
  task: string;
  /** The calling run's session: the result is delivered there. */
  sessionId?: string;
  callId?: string;
  signal?: AbortSignal;
  onSubagentEvent?: WorkerCallOptions["onSubagentEvent"];
}

/** Settled answer of one worker run (`workers.wait(id)` / `workers.waitAll()`). A failed call carries `error`; it never throws. */
export interface WorkerReply {
  id: string;
  taskId?: string;
  text: string;
  error?: string;
  metadata: SubAgentExecutionMetadata;
}

/** Handle returned immediately when `spawn` or `message` starts a worker in the background (or returns a finished crash replay). */
export interface WorkerLaunch {
  id: string;
  taskId: string;
  name: string;
  role?: string;
  sessionId: string;
  trackingId?: string;
  tools: string[];
  status: "running" | "completed" | "failed";
  text: string;
  error?: string;
  metadata?: SubAgentExecutionMetadata;
}

/** Confirmation returned when a running worker is steered mid-turn. */
export interface WorkerSteerResult {
  id: string;
  name: string;
  taskId: string;
  status: "steered";
  text: string;
}

/** Event emitted when a background worker settles (used by wake/delivery wiring). */
export interface WorkerCompletionEvent {
  reply: WorkerReply;
  taskId: string;
  workerName: string;
  kind: "dynamic" | "fixed";
  callId?: string;
  wake?: boolean;
  record?: BackgroundTaskRecord;
  cancelled?: boolean;
  /** The named session that started the task; unset for the Agent's own session. */
  sessionId?: string;
}

/** Options of one `spawn`/`message` call. */
export interface WorkerCallOptions {
  /** Aborts the worker's background run. */
  signal?: AbortSignal;
  /** The calling tool call's id: makes the call exactly-once across a crash and replay (the `subagents` tool passes it). */
  callId?: string;
  /** Set `true` to trigger automatic idle wake-up on the parent even when spawned outside a model tool call. */
  wake?: boolean;
  /** @internal The calling run's session, set by the SDK's delegation tools: the result is delivered there. */
  sessionId?: string;
  /** Receives the worker's live text and thinking deltas. */
  onSubagentEvent?: (event: {
    trackingId: string;
    delta?: string;
    thinkingDelta?: string;
    partialText?: string;
    partialThinking?: string;
  }) => void;
}

// Saved in `worker.json`: everything needed to rebuild a worker after a restart.
interface WorkerMeta {
  id: string;
  name: string;
  role?: string;
  kind?: "dynamic" | "fixed";
  instructions: string;
  tools: string[];
  sessionId: string;
  status: "open" | "closed";
  createdAt: number;
  closedAt?: number;
  /** The last call delivered: its key, a hash of its text, and how many runs the worker had then. Detects a replayed call. */
  last?: { key: string; text: string; marks: number };
}

// Live in-flight background execution handle attached to one `Entry`.
interface ActiveTask {
  taskId: string;
  promise: Promise<WorkerReply>;
  abortController: AbortController;
  cancelled?: boolean;
  /** Whether its result wakes (or is injected into) the parent when it settles. */
  wake?: boolean;
  /** The named session its result goes to; unset for the Agent's own session. */
  sessionId?: string;
  /** The task's turns, until the worker's own workers have answered. */
  run: WorkerRun;
}

interface Entry {
  meta: WorkerMeta;
  /** The worker's session folder (unset when the parent does not persist). */
  dir?: string;
  agent?: Agent;
  /** Its spending while it is not live: kept when its agent is let go (so a worker never saved to disk still shows in the report), or read once from its folder. */
  kept?: { model: string; totals: ReturnType<typeof readUsage>; workers: UsageNode[] };
  busy: boolean;
  active?: ActiveTask;
  lastReply?: WorkerReply;
  /** The named session that started a fixed sub-agent; a dynamic worker's own session id says who started it. */
  owner?: string;
  /** Adds what a fixed sub-agent's copy spent to its template and saves it, once; at its end, or when the parent closes. */
  absorb?: () => void;
}

const META_FILE = "worker.json";

// Fails with a one-line message when a required text field is missing; in: spawn/message/steer input, out: ValidationError.
function requireText(field: string, value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new ValidationError(`${field}: required, a non-empty string.`);
  return value.trim();
}

// Builds a safe <=64-char background task id from a worker id; in: worker id, out: validated task filename id.
function newBackgroundTaskId(workerId: string): string {
  const rand = newRunId().replace(/^run_/, "").slice(0, 12);
  return `${workerId.slice(0, 48)}-${rand}`.slice(0, 64);
}

// Collects steers recorded in `<session>/background/<taskId>.json` that never flushed into the worker's history or held steers; in: recoverBackgroundTasks, out: unapplied steer prompts.
function unappliedSteers(worker: Agent, record: BackgroundTaskRecord): string[] {
  if (!record.steers || record.steers.length === 0) return [];
  const known = new Set<string>(worker.pendingHeldPrompts());
  for (const m of worker.context.messages) {
    if (m.role !== "user") continue;
    if (typeof m.content === "string") {
      known.add(m.content);
    } else {
      const joined = m.content.map((p) => (p.type === "text" ? p.text : "")).join("");
      if (joined) known.add(joined);
    }
  }
  return record.steers.map((s) => s.text).filter((t) => !known.has(t));
}

// The ids of the fixed-worker runs a saved tree already holds, at any depth; in: readSavedWorker, out: the folders not to add again.
function countedRuns(nodes: UsageNode[], into: Set<string> = new Set()): Set<string> {
  for (const node of nodes) {
    for (const id of node.runs ?? []) into.add(id);
    countedRuns(node.workers, into);
  }
  return into;
}

// Reads a worker that is not in memory from its folder: its saved spending, model, and the workers saved inside it; in: a worker's session folder, out: usageNodes.
function readSavedWorker(dir: string | undefined): {
  model: string;
  totals: ReturnType<typeof readUsage>;
  workers: UsageNode[];
} {
  if (!dir) return { model: "unknown", totals: readUsage(undefined), workers: [] };
  let session: ReturnType<typeof loadSessionDir>;
  try {
    session = loadSessionDir(dir);
  } catch {
    session = null; // a session over the load limits: its spending is unknown here
  }
  const workers: UsageNode[] = [];
  const counted = countedRuns(readFixedUsage(session?.session.fixedUsage));
  const root = path.join(dir, "workers");
  let names: fs.Dirent[] = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    // no workers saved inside this one
  }
  for (const d of names) {
    if (!d.isDirectory()) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(root, d.name, META_FILE), "utf8")) as WorkerMeta;
      // An ended fixed worker is in the parent's `fixedUsage`; one still open at a crash is only in its own folder.
      if (meta.kind === "fixed" && (meta.status === "closed" || counted.has(meta.id))) continue;
      const inner = readSavedWorker(path.join(root, d.name));
      workers.push({
        id: meta.id,
        name: meta.name,
        ...(meta.role ? { role: meta.role } : {}),
        model: inner.model,
        status: meta.status,
        totals: inner.totals,
        workers: inner.workers,
      });
    } catch {
      // a damaged worker.json is skipped, as in load()
    }
  }
  // What its fixed workers' copies and its image tools spent is saved in its own tree.
  workers.push(...readFixedUsage(session?.session.fixedUsage));
  return { model: session?.session.model || "unknown", totals: readUsage(session?.session.usage), workers };
}

/** What a saved session folder and every worker saved below it spent in total (read from disk): the starting point of a chat-wide usage cap after a restart; in: Agent.beginChat, out: usage totals. */
export function savedSpend(dir: string): ReturnType<typeof readUsage> {
  const total = readUsage(undefined);
  const add = (node: { totals: ReturnType<typeof readUsage>; workers: UsageNode[] }): void => {
    mergeUsage(total, node.totals);
    for (const w of node.workers) add(w);
  };
  add(readSavedWorker(dir));
  return total;
}

/** The workers of one parent `Agent` (`agent.workers`). */
export class WorkerRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly completionListeners = new Set<(event: WorkerCompletionEvent) => void>();
  private recoveryPromise?: Promise<void>;
  /** True once the parent let go of these workers (close, or a move to another session): nothing starts after that. */
  private released = false;

  constructor(private readonly parent: Agent) {
    this.load();
  }

  /** Subscribes to background worker completions/failures; returns an unsubscribe function. */
  onCompletion(listener: (event: WorkerCompletionEvent) => void): () => void {
    this.completionListeners.add(listener);
    return () => {
      this.completionListeners.delete(listener);
    };
  }

  // Where this parent's workers live on disk, or undefined when it does not persist to a folder; in: the parent's persist config, out: load, create.
  private root(): string | undefined {
    const dir = this.parent.persistConfig?.dir;
    if (!dir || this.parent.stateless) return undefined;
    try {
      return path.join(sessionDirFor(dir, this.parent.sessionId), "workers");
    } catch {
      return undefined; // not a usable session id for a folder name
    }
  }

  // A task record write that never loses the answer (`writeTaskRecord`); in: the settlement and recovery paths, out: the record, or undefined.
  private writeRecord(taskId: string, write: () => BackgroundTaskRecord | undefined): BackgroundTaskRecord | undefined {
    return writeTaskRecord(taskId, write, this.parent.persistConfig?.onPersistError);
  }

  // Returns `<session>/background/` store when the parent persists to disk, else undefined; in: background task lifecycle, out: store.
  private backgroundStore(): BackgroundTaskStore | undefined {
    const dir = this.parent.persistConfig?.dir;
    if (!dir || this.parent.stateless) return undefined;
    try {
      return BackgroundTaskStore.forSession(dir, this.parent.sessionId);
    } catch {
      return undefined;
    }
  }

  // Reads every saved `worker.json` under the parent's session folder; a damaged one is reported on the bus and skipped; in: the constructor, out: this.entries.
  private load(): void {
    const root = this.root();
    if (!root) return;
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return; // nothing saved yet
    }
    for (const d of names) {
      if (!d.isDirectory()) continue;
      const dir = path.join(root, d.name);
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, META_FILE), "utf8")) as WorkerMeta;
        if (typeof meta.id !== "string" || typeof meta.sessionId !== "string" || !Array.isArray(meta.tools))
          throw new Error("missing fields");
        if (meta.kind === "fixed") continue; // fixed runs are one-shot and resumed via BackgroundTaskStore
        this.entries.set(meta.id, { meta, dir, busy: false });
      } catch (err) {
        telemetryBus.emitWarning(
          "worker.invalid",
          `[Agent Accelerator] ${path.join(dir, META_FILE)} is not a valid worker and is skipped: ${err instanceof Error ? err.message : String(err)}`,
          { dir }
        );
      }
    }
  }

  // Saves a worker's `worker.json` durably (a no-op when the parent does not persist); in: spawn, launch, close, out: the worker folder.
  private save(entry: Entry): void {
    if (entry.dir) writeFileDurable(path.join(entry.dir, META_FILE), JSON.stringify(entry.meta, null, 2) + "\n");
  }

  // True when this call is the one that last reached the worker (same call key and text): a replay after a crash; in: spawn and message, out: exactly-once handling.
  private isReplay(entry: Entry, key: string | undefined, text: string): boolean {
    return !!key && entry.meta.last?.key === key && entry.meta.last.text === hashSessionPart(text);
  }

  // The key that identifies one tool call across a restart: the parent run plus the call id; in: WorkerCallOptions.callId, out: replay detection.
  private callKey(callId: string | undefined): string | undefined {
    return callId ? `${this.parent.runMarks[this.parent.runMarks.length - 1]?.id ?? ""}:${callId}` : undefined;
  }

  /**
   * Starts a worker on `spec.task` in the background and returns immediately with its launch handle (`status: "running"`).
   * With `opts.callId`, a crash replay finds the existing worker instead of creating a duplicate.
   */
  async spawn(spec: WorkerSpec, opts: WorkerCallOptions = {}): Promise<WorkerLaunch> {
    this.assertParentOpen();
    const name = requireText("name", spec?.name);
    const task = requireText("task", spec?.task);
    this.parent.checkChatCap();
    const key = this.callKey(opts.callId);
    const slug = sanitizeToolName(name).slice(0, 24).replace(/-+$/, "") || "worker";
    let id = "";
    let entry: Entry | undefined;
    for (let n = 0; ; n++) {
      id = `${slug}-${hashSessionPart(n === 0 ? (key ?? globalThis.crypto.randomUUID()) : `${key ?? globalThis.crypto.randomUUID()}#${n}`)}`;
      entry = this.entries.get(id);
      if (!entry || (this.startedBy(id, opts.sessionId) && this.isReplay(entry, key, task))) break;
    }
    entry ??= await this.create(id, name, task, key, spec, opts.sessionId);
    return this.launch(entry, task, key, opts);
  }

  /** Sends a follow-up `text` to an idle open worker in the background and returns immediately; use `steer()` when busy. */
  async message(id: string, text: string, opts: WorkerCallOptions = {}): Promise<WorkerLaunch> {
    this.assertParentOpen();
    const entry = this.open(id);
    if (entry.meta.kind === "fixed") {
      throw new ValidationError(
        `Worker "${id}" is a fixed sub-agent and cannot be messaged with "message"; call the "${entry.meta.name}" tool to start a new run or steer while running.`
      );
    }
    const clean = requireText("text", text);
    this.parent.checkChatCap();
    return this.launch(entry, clean, this.callKey(opts.callId), opts);
  }

  /** Starts a fixed `subagents: [...]` sub-agent in the background on the shared runner and returns immediately. @internal */
  async launchFixed(req: FixedWorkerLaunchRequest): Promise<WorkerLaunch> {
    this.assertParentOpen();
    const cleanTask = requireText("task", req.task);
    this.parent.checkChatCap();
    const key = this.callKey(req.callId);
    const slug = sanitizeToolName(req.name).slice(0, 24).replace(/-+$/, "") || "worker";
    const workersDir = this.root();
    const persist = workersDir
      ? {
          dir: workersDir,
          ...(this.parent.persistConfig?.loadLimits ? { loadLimits: this.parent.persistConfig.loadLimits } : {}),
        }
      : undefined;

    let id = "";
    let entry: Entry | undefined;
    for (let n = 0; ; n++) {
      const seed = key ? (n === 0 ? key : `${key}#${n}`) : globalThis.crypto.randomUUID();
      id = `${slug}-${hashSessionPart(seed)}`;
      entry = this.entries.get(id);
      if (!entry) break;
      if (entry.meta.kind === "fixed" && this.startedBy(id, req.sessionId) && this.isReplay(entry, key, cleanTask))
        break;
    }

    if (entry?.busy && entry.active && this.isReplay(entry, key, cleanTask)) {
      return {
        id: entry.meta.id,
        taskId: entry.active.taskId,
        name: entry.meta.name,
        ...(entry.meta.role ? { role: entry.meta.role } : {}),
        sessionId: entry.meta.sessionId,
        tools: [...entry.meta.tools],
        status: "running",
        text: `[worker ${entry.meta.id}] running in background (task ${entry.active.taskId}).`,
      };
    }
    if (entry && this.isReplay(entry, key, cleanTask) && entry.lastReply) {
      const prev = entry.lastReply;
      return {
        id: entry.meta.id,
        taskId: prev.taskId ?? `replay-${entry.meta.id}`.slice(0, 64),
        name: entry.meta.name,
        ...(entry.meta.role ? { role: entry.meta.role } : {}),
        sessionId: entry.meta.sessionId,
        tools: [...entry.meta.tools],
        status: prev.error ? "failed" : "completed",
        text: prev.text,
        ...(prev.error ? { error: prev.error } : {}),
        metadata: prev.metadata,
      };
    }

    reserveSpawn(this.parent, 1); // a fixed sub-agent counts toward `maxTotalSubagents` too
    const subSessionId = createChildSessionId(this.parent.sessionId, slug);
    const worker: Agent =
      typeof req.template.fork === "function"
        ? req.template.fork(subSessionId, this.parent.sessionId, persist)
        : req.template;
    const ownsCopy = worker !== req.template;
    if (ownsCopy && this.parent.chat) worker.chat = this.parent.chat;

    const meta: WorkerMeta = {
      id,
      name: req.name,
      ...(req.role?.trim() ? { role: req.role.trim() } : {}),
      kind: "fixed",
      instructions: worker.instructions ?? "",
      tools: Object.keys(worker.tools ?? {}),
      sessionId: subSessionId,
      status: "open",
      createdAt: Date.now(),
      ...(key ? { last: { key, text: hashSessionPart(cleanTask), marks: 0 } } : {}),
    };
    const owner = this.namedSession(req.sessionId);
    const fixedEntry: Entry = {
      meta,
      ...(workersDir ? { dir: path.join(workersDir, subSessionId) } : {}),
      agent: worker,
      busy: false,
      ...(owner ? { owner } : {}),
    };
    this.entries.set(id, fixedEntry);
    this.save(fixedEntry);

    return this.startExecution({
      entry: fixedEntry,
      agent: worker,
      kind: "fixed",
      text: cleanTask,
      callId: req.callId,
      onSubagentEvent: req.onSubagentEvent,
      signal: req.signal,
      wake: true,
      sessionId: req.sessionId,
      replayed: false,
      onSettle: this.fixedSettleCleanup(fixedEntry, worker, req.template, ownsCopy),
    });
  }

  // Returns the settlement cleanup callback shared by fresh fixed launches and recovered fixed background tasks; in: launchFixed/recoverBackgroundTasks, out: async callback.
  private fixedSettleCleanup(
    fixedEntry: Entry,
    worker: Agent,
    template: Agent,
    ownsCopy: boolean
  ): () => Promise<void> {
    if (ownsCopy) {
      fixedEntry.absorb = () => {
        // Counted once: after a crash the same run can end again, and its totals hold everything it spent.
        if (template.hasCountedRun(fixedEntry.meta.id)) return;
        template.absorbUsage(worker.usageTotals);
        template.absorbWorkers(worker.startedWorkerNodes());
        template.absorbImageUsage(worker);
        template.countRun(fixedEntry.meta.id); // saved in the same write as what it adds
        this.parent.flushPersist();
      };
    }
    return async () => {
      if (ownsCopy) {
        try {
          await worker.waitForSubagents();
        } catch {
          // why: nested waits should not block absorbing spent usage before teardown.
        }
        try {
          fixedEntry.absorb?.();
        } catch {
          // why: bookkeeping must never fail settlement.
        }
        try {
          if (!fixedEntry.dir) worker.reset();
        } catch {
          // why: clearing a one-shot copy's history is best-effort.
        }
        try {
          worker.close();
        } catch {
          // why: releasing worker folder locks on completion is best-effort.
        }
      }
      fixedEntry.agent = undefined;
      fixedEntry.meta.status = "closed";
      fixedEntry.meta.closedAt = Date.now();
      try {
        this.save(fixedEntry);
      } catch {
        // why: the worker's own file is bookkeeping; its answer must still be delivered.
      }
    };
  }

  /**
   * Re-attaches and resumes `"running"` background worker tasks found in `<session>/background/` after a restart/SIGKILL.
   * Registers an internal recovery promise awaited by `waitAll()` so `waitForIdle()` cannot return before recovery binds. @internal
   */
  recoverBackgroundTasks(records: readonly BackgroundTaskRecord[]): void {
    if (records.length === 0 || this.parent.isClosed) return;
    const workersDir = this.root();
    if (!workersDir) return;
    const pending = records.filter((r) => r.status === "running" && !this.entries.get(r.workerId)?.active);
    if (pending.length === 0) return;

    const persist = {
      dir: workersDir,
      ...(this.parent.persistConfig?.loadLimits ? { loadLimits: this.parent.persistConfig.loadLimits } : {}),
    };

    const recovery = (async () => {
      for (const record of pending) {
        if (this.parent.isClosed) return;
        if (this.entries.get(record.workerId)?.active) continue;
        if (this.backgroundStore()?.get(record.id)?.status !== "running") continue; // cancelled meanwhile (`reset()`)
        try {
          if (record.kind === "fixed") {
            const template = this.parent.fixedWorker(record.workerName);
            if (!template) {
              const reason = `Cannot recover fixed sub-agent "${record.workerName}": no matching template on restarted agent.`;
              this.writeRecord(record.id, () => this.backgroundStore()?.markFailed(record.id, reason));
              continue;
            }
            const worker = template.fork(record.workerSessionId, this.parent.sessionId, persist);
            if (this.parent.isClosed) {
              if (!worker.isClosed) worker.close();
              return;
            }
            const ownsCopy = worker !== template;
            if (ownsCopy && this.parent.chat) worker.chat = this.parent.chat;
            const fixedEntry: Entry = {
              meta: {
                id: record.workerId,
                name: record.workerName,
                kind: "fixed",
                instructions: record.instructions ?? "",
                tools: [...(record.tools ?? [])],
                sessionId: record.workerSessionId,
                status: "open",
                createdAt: record.startedAt,
              },
              dir: path.join(workersDir, record.workerSessionId),
              agent: worker,
              busy: false,
            };
            this.entries.set(record.workerId, fixedEntry);
            this.startExecution({
              entry: fixedEntry,
              agent: worker,
              kind: "fixed",
              text: record.task,
              callId: record.callId,
              wake: true,
              replayed: true,
              existingTaskId: record.id,
              priorRunId: record.priorRunId,
              recoveredSteers: unappliedSteers(worker, record),
              onSettle: this.fixedSettleCleanup(fixedEntry, worker, template, ownsCopy),
            });
            continue;
          }

          const entry =
            this.entries.get(record.workerId) ??
            (() => {
              const created: Entry = {
                meta: {
                  id: record.workerId,
                  name: record.workerName,
                  kind: "dynamic",
                  instructions: record.instructions ?? "",
                  tools: [...(record.tools ?? [])],
                  sessionId: record.workerSessionId,
                  status: "open",
                  createdAt: record.startedAt,
                },
                dir: path.join(workersDir, record.workerSessionId),
                busy: false,
              };
              this.entries.set(record.workerId, created);
              return created;
            })();
          const worker = (entry.agent ??= await this.build(entry));
          if (this.parent.isClosed) return;
          this.startExecution({
            entry,
            agent: worker,
            kind: "dynamic",
            text: record.task,
            callId: record.callId,
            wake: true,
            replayed: true,
            existingTaskId: record.id,
            priorRunId: record.priorRunId,
            recoveredSteers: unappliedSteers(worker, record),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.writeRecord(record.id, () => this.backgroundStore()?.markFailed(record.id, message));
        }
      }
    })();

    const prev = this.recoveryPromise;
    const chained = prev ? prev.then(() => recovery) : recovery;
    this.recoveryPromise = chained;
    void chained.finally(() => {
      if (this.recoveryPromise === chained) this.recoveryPromise = undefined;
    });
  }

  /** Steers a currently running worker mid-turn, persisting the redirect and injecting it into its next turn. */
  steer(id: string, text: string): WorkerSteerResult {
    this.assertParentOpen();
    const entry = this.open(id);
    const clean = requireText("text", text);
    if (!entry.busy || !entry.active || !entry.agent) {
      throw new ValidationError(`Worker "${id}" is not currently running; use message() to send a new task.`);
    }
    const taskId = entry.active.taskId;
    entry.active.run.steer(clean);
    this.backgroundStore()?.appendSteer(taskId, clean, Date.now());
    return {
      id: entry.meta.id,
      name: entry.meta.name,
      taskId,
      status: "steered",
      text: `Steered worker ${entry.meta.id} (task ${taskId}).`,
    };
  }

  /** Steers a running fixed worker only when it belongs to `expectedName`; used by `agentToTool`. @internal */
  steerFixed(id: string, expectedName: string, text: string): WorkerSteerResult {
    this.assertParentOpen();
    const entry = this.open(id);
    if (entry.meta.kind !== "fixed" || entry.meta.name !== expectedName) {
      throw new ValidationError(
        `Worker "${id}" does not belong to fixed sub-agent "${expectedName}"; pass an id returned by "${expectedName}".`
      );
    }
    return this.steer(id, text);
  }

  /** Waits for an active worker run (or returns the most recent settled reply if it already finished). */
  async wait(id: string): Promise<WorkerReply> {
    const entry = this.entries.get(id);
    if (!entry) throw new ValidationError(`No worker with id "${id}". Use list to see the open workers.`);
    if (entry.active) return entry.active.promise;
    if (entry.lastReply) return entry.lastReply;
    throw new ValidationError(`Worker "${id}" has no active or completed task to wait for.`);
  }

  /** How many running background tasks will hand their result to the Agent's own session when they settle (a cancelled or named-session one is not counted); 1 while a restart is still recovering tasks. Used to tell whether a piece of work is still going on. @internal */
  awaitingWake(): number {
    if (this.recoveryPromise) return 1;
    let count = 0;
    for (const e of this.entries.values()) {
      if (e.active?.wake === true && !e.active.cancelled && e.active.sessionId === undefined) count++;
    }
    return count;
  }

  /** True when recovery is binding or any worker on this registry (or a nested child tree) is still running. @internal */
  hasActive(): boolean {
    if (this.recoveryPromise) return true;
    for (const e of this.entries.values()) {
      if (e.active || e.agent?.workers.hasActive()) return true;
    }
    return false;
  }

  /** Waits until all dynamic workers (and nested workers they started) settle, and returns their settled replies. */
  async waitAll(): Promise<WorkerReply[]> {
    while (this.hasActive()) {
      if (this.recoveryPromise) {
        await this.recoveryPromise;
        continue;
      }
      const entries = [...this.entries.values()];
      const active = entries.flatMap((e) => (e.active ? [e.active.promise] : []));
      const nested = entries.flatMap((e) => (e.agent?.workers.hasActive() ? [e.agent.workers.waitAll()] : []));
      await Promise.all([...active, ...nested]);
    }
    return [...this.entries.values()].flatMap((e) => (e.lastReply ? [e.lastReply] : []));
  }

  /** Aborts an active worker's background run, marks it cancelled on disk, and returns its settled reply. */
  async cancel(id: string, reason = "Worker cancelled"): Promise<WorkerReply | undefined> {
    const entry = this.entries.get(id);
    if (!entry) throw new ValidationError(`No worker with id "${id}". Use list to see the open workers.`);
    const active = entry.active;
    if (!active) return undefined;
    active.cancelled = true;
    const err = new Error(reason);
    active.abortController.abort(err);
    entry.agent?.interrupt(err);
    entry.agent?.cancelSubagents(); // its own workers too: nobody would read their answers
    return active.promise;
  }

  /** Saves what is still running while the parent's session folder is still locked: a fixed sub-agent's spending, and every running task as cancelled. Synchronous; used by `close()`. @internal */
  recordBeforeClose(): void {
    const store = this.backgroundStore();
    for (const entry of this.entries.values()) {
      if (!entry.active) continue;
      try {
        entry.absorb?.();
        store?.markCancelled(entry.active.taskId, { error: "Agent closed" });
      } catch {
        // why: bookkeeping of one task must never stop the close.
      }
    }
  }

  /** Cancels the running tasks one session started (used by `reset()`). @internal */
  cancelSession(sessionId: string | undefined): void {
    for (const entry of this.entries.values()) {
      if (entry.active && this.startedBy(entry.meta.id, sessionId))
        void this.cancel(entry.meta.id, "The conversation was reset").catch(noop);
    }
  }

  /** Closes an idle worker: it can no longer be messaged, its session stays on disk (and in `usageReport`). */
  close(id: string): WorkerInfo {
    const entry = this.open(id);
    if (entry.meta.kind === "fixed") {
      throw new ValidationError(`Worker "${id}" is a fixed sub-agent and closes automatically when its run finishes.`);
    }
    if (entry.busy)
      throw new ValidationError(`Worker "${id}" is busy with a run; steer, cancel, or wait for it before closing it.`);
    entry.meta.status = "closed";
    entry.meta.closedAt = Date.now();
    this.save(entry);
    this.letGo(entry);
    return this.info(entry);
  }

  // Closes every live worker agent (their sessions stay saved), cancelling active background runs first; in: parent.close() and leaveSession, out: no live worker agents.
  closeLive(): void {
    this.released = true;
    for (const entry of this.entries.values()) this.letGo(entry);
  }

  // Keeps what a live worker spent, aborts any in-flight background run, and closes its agent; in: close and closeLive, out: entry.kept, no entry.agent.
  private letGo(entry: Entry): void {
    const active = entry.active;
    if (active) {
      active.cancelled = true;
      active.abortController.abort(new Error("Agent closed"));
    }
    const agent = entry.agent;
    if (!agent) return;
    if (entry.meta.kind !== "fixed") {
      entry.kept = {
        model: modelName(agent.modelStringOrSpec),
        totals: readUsage(agent.usageTotals),
        workers: [...agent.workers.usageNodes(), ...agent.imageUsageNodes()],
      };
    }
    if (typeof (agent as { close?: unknown }).close === "function" && !agent.isClosed) {
      try {
        agent.close();
      } catch {
        // why: closing a forked or already-closed worker during shutdown is best-effort.
      }
    }
    entry.agent = undefined;
  }

  /** The open dynamic workers plus any currently active fixed sub-agents. */
  list(): WorkerInfo[] {
    return [...this.entries.values()]
      .filter((e) => e.meta.status === "open" && (e.meta.kind !== "fixed" || e.busy))
      .map((e) => this.info(e));
  }

  /** The parent's finished turns, the numbers `spawn` accepts for `history`. */
  turns(): Turn[] {
    return finishedTurns(this.parent.context.messages, this.parent.runMarks);
  }

  /** Every dynamic worker (open and closed) as a usage tree (fixed workers live on `fixedWorkerNodes`, never here). */
  usageNodes(): UsageNode[] {
    return [...this.entries.values()]
      .filter((entry) => entry.meta.kind !== "fixed")
      .map((entry) => {
        const { id, name, role, status } = entry.meta;
        const base = { id, name, ...(role ? { role } : {}), status };
        if (entry.agent)
          return {
            ...base,
            model: modelName(entry.agent.modelStringOrSpec),
            totals: entry.agent.usageTotals,
            workers: [...entry.agent.workers.usageNodes(), ...entry.agent.imageUsageNodes()],
          };
        entry.kept ??= readSavedWorker(entry.dir);
        return { ...base, ...entry.kept };
      });
  }

  // Throws once the parent is closed: no worker starts again; in: spawn, message and steer, out: ValidationError.
  private assertParentOpen(): void {
    if (this.parent.isClosed)
      throw new ValidationError(
        "[Agent Accelerator] The parent agent is closed (close() was called): create a new Agent."
      );
  }

  // The session id when it names another conversation than the Agent's own, else undefined; in: a call's session, out: who owns what it starts.
  private namedSession(sessionId: string | undefined): string | undefined {
    return sessionId && sessionId !== this.parent.sessionId ? sessionId : undefined;
  }

  /** True when this session (unset: the Agent's own) started the worker. A dynamic worker's own session id ends in a mark of the named session that started it, so this holds after a restart. @internal */
  startedBy(id: string, sessionId: string | undefined): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    const owner = this.namedSession(sessionId);
    if (entry.meta.kind === "fixed") return entry.owner === owner;
    return owner
      ? entry.meta.sessionId.endsWith(`-sub-${id}.${hashSessionPart(owner)}`)
      : !/\.[0-9a-f]{8}$/.test(entry.meta.sessionId);
  }

  /** Refuses a worker that another session started, in the words used for one that does not exist. @internal */
  assertStartedBy(id: string, sessionId: string | undefined): void {
    if (!this.startedBy(id, sessionId))
      throw new ValidationError(`No worker with id "${id}". Use list to see the open workers.`);
  }

  // The open worker with this id, or a ValidationError that says what to do; in: message, steer and close, out: the entry.
  private open(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new ValidationError(`No worker with id "${id}". Use list to see the open workers.`);
    if (entry.meta.status === "closed")
      throw new ValidationError(`Worker "${id}" is closed. Spawn a new worker instead.`);
    return entry;
  }

  // The public view of one worker; in: an entry, out: list and close.
  private info(entry: Entry): WorkerInfo {
    const { id, name, role, tools, kind } = entry.meta;
    return {
      id,
      name,
      ...(role ? { role } : {}),
      ...(kind ? { kind } : {}),
      tools: [...tools],
      busy: entry.busy,
      ...(entry.active ? { activeTaskId: entry.active.taskId } : {}),
    };
  }

  // Emits a completion notification to registered listeners without throwing into the background task; in: event, out: listeners.
  private emitCompletion(event: WorkerCompletionEvent): void {
    for (const listener of [...this.completionListeners]) {
      try {
        listener(event);
      } catch {
        // why: a failing wake listener must not crash background task settlement.
      }
    }
  }

  // Checks a new worker's request and counts it against `maxTotalSubagents`, given back when making the worker fails; in: spawn, out: a new open entry.
  private async create(
    id: string,
    name: string,
    task: string,
    key: string | undefined,
    spec: WorkerSpec,
    session?: string
  ): Promise<Entry> {
    const parent = this.parent;
    if (!parent.subagentModel) {
      throw new ConfigError(
        "[Agent Accelerator] Cannot spawn workers: no sub-agent model is configured. Set dynamicSubagents.model in Agent config, or set a default worker model with setModels() or setSubAgentModel()."
      );
    }
    const maxOpen = parent.dynamicSubagents?.maxSpawn ?? Infinity;
    const openDynamic = [...this.entries.values()].filter((e) => e.meta.status === "open" && e.meta.kind !== "fixed");
    if (openDynamic.length >= maxOpen) {
      throw new ValidationError(
        `Too many open workers (${maxOpen} is the limit). Close one first; open workers: ${openDynamic
          .map((w) => w.meta.id)
          .join(", ")}.`
      );
    }
    const pool = parent.dynamicSubagents?.tools ?? {};
    const requested = spec.tools ?? [];
    const unknown = requested.filter((n) => Object.keys(grantWorkerTools(pool, [n])).length === 0);
    if (unknown.length > 0) {
      const names = Object.keys(pool);
      throw new ValidationError(
        `tools: unknown worker tool(s) ${unknown.map((n) => `"${n}"`).join(", ")}; ` +
          (names.length > 0 ? `the pool is [${names.join(", ")}].` : "no worker tools are available, omit tools.")
      );
    }
    const history = spec.history ?? "none";
    const owner = this.namedSession(session);
    if (owner && history !== "none" && history !== 0) {
      throw new ValidationError("history: only the Agent's own conversation can be copied into a worker; omit it.");
    }
    const messages = history === "none" ? [] : historyUpTo(parent.context.messages, parent.runMarks, history);
    const budget = reserveSpawn(parent, 1);
    try {
      return await this.make(id, name, task, key, spec, messages, owner);
    } catch (err) {
      budget.spawned = Math.max(0, budget.spawned - 1); // a worker that was never made does not count
      throw err;
    }
  }

  // Makes the new worker: its meta, its Agent (seeded with the copied history) and `worker.json`; in: create, out: the open entry (none on failure).
  private async make(
    id: string,
    name: string,
    task: string,
    key: string | undefined,
    spec: WorkerSpec,
    messages: Message[],
    owner: string | undefined
  ): Promise<Entry> {
    const pool = this.parent.dynamicSubagents?.tools ?? {};
    // A named session's worker carries a mark of that session in its own id (see `startedBy`).
    const sessionId = createFixedChildSessionId(this.parent.sessionId, owner ? `${id}.${hashSessionPart(owner)}` : id);
    const root = this.root();
    const meta: WorkerMeta = {
      id,
      name,
      ...(spec.role?.trim() ? { role: spec.role.trim() } : {}),
      instructions: spec.instructions?.trim() ?? "",
      tools: Object.keys(grantWorkerTools(pool, spec.tools ?? [])),
      sessionId,
      status: "open",
      createdAt: Date.now(),
      ...(key ? { last: { key, text: hashSessionPart(task), marks: 0 } } : {}),
    };
    const entry: Entry = { meta, ...(root ? { dir: path.join(root, sessionId) } : {}), busy: false };
    // Registered before the first await: parallel spawns of one model turn must see each other for the open-worker limit.
    this.entries.set(id, entry);
    try {
      entry.agent = await this.build(entry);
      if (messages.length > 0) entry.agent.context.messages = messages;
      this.save(entry);
    } catch (err) {
      this.entries.delete(id);
      throw err;
    }
    return entry;
  }

  // Builds a worker's Agent from its saved meta; a worker reloaded after a restart gets its saved history back; in: create and launch, out: the worker Agent.
  private async build(entry: Entry): Promise<Agent> {
    const { Agent: AgentClass } = await import("./agent.ts");
    const { meta } = entry;
    const root = this.root();
    const agent = new AgentClass(
      buildDynamicWorkerConfig(this.parent, {
        name: meta.name,
        role: meta.role,
        instructions: meta.instructions,
        sessionId: meta.sessionId,
        tools: grantWorkerTools(this.parent.dynamicSubagents?.tools ?? {}, meta.tools),
        persistent: { dir: root },
      })
    );
    agent.parentSessionId = this.parent.sessionId;
    agent.chat = this.parent.chat; // the worker's turns count into the chat-wide cap and are checked against it
    // A cut-off run was already loaded by the constructor; otherwise bring back what the worker said so far.
    const saved = entry.dir && agent.context.messages.length === 0 ? loadSessionDir(entry.dir)?.session : undefined;
    if (saved) agent.importSession(saved);
    return agent;
  }

  // Starts a worker run asynchronously in the background (or returns a settled crash-replay handle); in: spawn/message, out: WorkerLaunch.
  private async launch(
    entry: Entry,
    text: string,
    key: string | undefined,
    opts: WorkerCallOptions
  ): Promise<WorkerLaunch> {
    if (entry.busy) {
      if (entry.active && this.isReplay(entry, key, text)) {
        return {
          id: entry.meta.id,
          taskId: entry.active.taskId,
          name: entry.meta.name,
          ...(entry.meta.role ? { role: entry.meta.role } : {}),
          sessionId: entry.meta.sessionId,
          tools: [...entry.meta.tools],
          status: "running",
          text: `[worker ${entry.meta.id}] running in background (task ${entry.active.taskId}).`,
        };
      }
      const task = entry.active ? ` with task "${entry.active.taskId}"` : " starting a task";
      throw new ValidationError(
        `Worker "${entry.meta.id}" is busy${task}; use steer() to redirect it or wait for it to finish.`
      );
    }

    entry.busy = true; // claimed before the first await, so a second call sees it
    try {
      return await this.startTask(entry, text, key, opts);
    } finally {
      if (!entry.active) entry.busy = false;
    }
  }

  // Builds the worker's Agent if it is not live and starts `text` on it, or answers a crash replay from its history; in: launch, which holds the worker busy, out: WorkerLaunch.
  private async startTask(
    entry: Entry,
    text: string,
    key: string | undefined,
    opts: WorkerCallOptions
  ): Promise<WorkerLaunch> {
    const { meta } = entry;
    const agent = (entry.agent ??= await this.build(entry));
    // The parent may have been closed, or have let go of this worker, while it was being built.
    if (this.released || this.parent.isClosed || meta.status !== "open") {
      this.letGo(entry);
      this.assertParentOpen();
      throw new ValidationError(`Worker "${meta.id}" is closed. Spawn a new worker instead.`);
    }
    const replayed =
      this.isReplay(entry, key, text) && meta.last !== undefined ? agent.runMarks[meta.last.marks] : undefined;
    const runIds = this.parent.runLineage();
    const lineageBase = {
      name: meta.name,
      sessionId: meta.sessionId,
      parentSessionId: this.parent.sessionId,
      role: meta.role,
      task: text,
      runId: newRunId(),
      turnId: newTurnId(),
      ...runIds,
    };

    // Crash replay of a call that had already ended or answered on disk: return without starting a second run.
    if (replayed) {
      if (replayed.end && replayed.end !== "done" && replayed.end !== "stopped") {
        const message = `the worker's run did not finish before the restart (${replayed.end})`;
        const errorText = `Error in worker ${meta.id}: ${message}`;
        const metadata = workerMetadata({
          ...lineageBase,
          displayId: `${meta.name.toUpperCase()}-replay`,
          durationMs: 0,
          error: message,
          errorText,
          steps: [],
        });
        entry.lastReply = { id: meta.id, text: errorText, error: message, metadata };
        return {
          id: meta.id,
          taskId: `replay-${meta.id}`.slice(0, 64),
          name: meta.name,
          ...(meta.role ? { role: meta.role } : {}),
          sessionId: meta.sessionId,
          tools: [...meta.tools],
          status: "failed",
          text: errorText,
          error: message,
          metadata,
        };
      }
      const saved = savedAnswer(agent.context.messages);
      if (saved) {
        const replyText = saved.text.trim()
          ? saved.text
          : `(the worker produced no text${saved.finishReason ? `; finish reason: ${saved.finishReason}` : ""})`;
        const metadata = workerMetadata({
          ...lineageBase,
          displayId: `${meta.name.toUpperCase()}-replay`,
          durationMs: 0,
          result: saved,
          steps: [],
        });
        entry.lastReply = { id: meta.id, text: replyText, metadata };
        return {
          id: meta.id,
          taskId: `replay-${meta.id}`.slice(0, 64),
          name: meta.name,
          ...(meta.role ? { role: meta.role } : {}),
          sessionId: meta.sessionId,
          tools: [...meta.tools],
          status: "completed",
          text: replyText,
          metadata,
        };
      }
    }

    if (!replayed) {
      if (key) meta.last = { key, text: hashSessionPart(text), marks: agent.runMarks.length };
      else delete meta.last;
      this.save(entry);
    }

    return this.startExecution({
      entry,
      agent,
      kind: "dynamic",
      text,
      callId: opts.callId,
      onSubagentEvent: opts.onSubagentEvent,
      signal: opts.signal,
      wake: opts.wake,
      sessionId: opts.sessionId,
      replayed: Boolean(replayed),
    });
  }

  // Shared non-blocking background execution core for both dynamic workers and fixed sub-agents; in: launch/launchFixed/recoverBackgroundTasks, out: WorkerLaunch.
  private startExecution(params: {
    entry: Entry;
    agent: Agent;
    kind: "dynamic" | "fixed";
    text: string;
    callId?: string;
    onSubagentEvent?: WorkerCallOptions["onSubagentEvent"];
    signal?: AbortSignal;
    wake?: boolean;
    sessionId?: string;
    replayed: boolean;
    existingTaskId?: string;
    priorRunId?: string;
    recoveredSteers?: string[];
    onSettle?: () => Promise<void>;
  }): WorkerLaunch {
    const { entry, agent, kind, text, onSettle } = params;
    const { meta } = entry;
    const runIds = this.parent.runLineage();
    const lineageBase = {
      name: meta.name,
      sessionId: meta.sessionId,
      parentSessionId: this.parent.sessionId,
      role: meta.role,
      task: text,
      runId: newRunId(),
      turnId: newTurnId(),
      ...runIds,
    };

    const taskId = params.existingTaskId ?? newBackgroundTaskId(meta.id);
    // Only a named session is recorded: a task of the Agent's own session needs no address.
    const target = params.sessionId && params.sessionId !== this.parent.sessionId ? params.sessionId : undefined;
    const startTime = nowMs();
    const store = this.backgroundStore();
    if (!params.existingTaskId) {
      const startedAt = Date.now();
      store?.create({
        id: taskId,
        kind,
        workerId: meta.id,
        workerName: meta.name,
        workerSessionId: meta.sessionId,
        callId: params.callId,
        parentRunId: lineageBase.parentRunId,
        ...(target ? { sessionId: target } : {}),
        priorRunId: agent.runMarks.at(-1)?.id ?? "",
        task: text,
        instructions: meta.instructions,
        tools: meta.tools,
        ...(params.wake !== undefined ? { wake: params.wake } : {}),
        startedAt,
      });
    }

    const live = openWorkerTrace({
      name: meta.name,
      sessionId: meta.sessionId,
      parentSessionId: this.parent.sessionId,
      task: text,
      role: meta.role,
      ...(target ? {} : { parent: this.parent }), // a named session's trace is never saved with the Agent's own
      emit: params.onSubagentEvent,
    });
    const lineage = { ...lineageBase, displayId: live.displayId };
    agent.workerLineage = { runId: lineage.runId, rootRunId: runIds.rootRunId }; // for the workers it starts
    // A sub-agent a run started is part of that run's work: every turn counts against the parent's `budget`, which can stop it. One started from code outside a run is only counted, when it settles.
    const ofRun = this.parent.isBusy;
    agent.budgetParent = ofRun ? this.parent : undefined;

    const abortController = new AbortController();
    const run = new WorkerRun(agent);
    const onAbort = (reason?: unknown): void => {
      if (!agent.isClosed) {
        agent.interrupt(reason instanceof Error ? reason : undefined);
      }
    };
    const onExternalAbort = (): void => {
      abortController.abort(params.signal?.reason);
    };
    const onControllerAbort = (): void => {
      onAbort(abortController.signal.reason);
    };
    abortController.signal.addEventListener("abort", onControllerAbort, { once: true });
    if (params.signal) {
      if (params.signal.aborted) abortController.abort(params.signal.reason);
      else params.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    entry.busy = true;
    const active: ActiveTask = {
      taskId,
      promise: Promise.resolve({} as WorkerReply),
      abortController,
      ...(params.wake !== undefined ? { wake: params.wake } : {}),
      ...(target ? { sessionId: target } : {}),
      run,
    };
    entry.active = active;

    // For fresh runs (or crashed runs killed before turn 0 persisted), start a stream synchronously so `steer()` works immediately.
    // A recovered task has begun only if the worker saved a run after the one it had before; else what its history ends with is an earlier answer.
    const begun = params.priorRunId === undefined || (agent.runMarks.at(-1)?.id ?? "") !== params.priorRunId;
    const shouldResumeWorker = params.existingTaskId
      ? begun && (agent.interrupted().length > 0 || savedAnswer(agent.context.messages) !== undefined)
      : params.replayed;

    let streamDetach: (() => void) | undefined;
    const recovered = params.recoveredSteers ?? [];
    const fresh = !shouldResumeWorker && !abortController.signal.aborted && !params.signal?.aborted;
    // A run that cannot even start fails its task like any other failure, so the worker is never left busy.
    let startError: { error: unknown } | undefined;
    if (fresh) {
      try {
        const stream = agent.stream(text, { onTurn: live.onWorkerTurn });
        streamDetach = live.attachToStream(stream);
        run.add(stream.result());
        for (const steer of recovered) run.steer(steer);
      } catch (error) {
        startError = { error };
      }
    }

    const promise = (async (): Promise<WorkerReply> => {
      let record: BackgroundTaskRecord | undefined;
      let settledReply: WorkerReply;
      let cancelled = false;
      try {
        if (startError) throw startError.error;
        if (abortController.signal.aborted || params.signal?.aborted) {
          throw new Error("aborted before the worker started");
        }
        if (!fresh) {
          run.add(agent.resume());
          for (const steer of recovered) run.steer(steer);
        }
        let resolved: WorkerRunResult | undefined;
        try {
          resolved = await run.settle(abortController.signal);
        } finally {
          streamDetach?.();
        }
        if (!resolved) throw new Error("the worker had nothing to resume");
        run.close(false);
        if (resolved && !resolved.timing) {
          const lastTiming = agent.timings().at(-1);
          if (lastTiming) resolved = { ...resolved, timing: lastTiming };
        }
        if (onSettle) await onSettle();
        const finalResult = resolved;
        const reply = finalResult.text.trim()
          ? finalResult.text
          : `(the worker produced no text${finalResult.finishReason ? `; finish reason: ${finalResult.finishReason}` : ""})`;
        const metadata = workerMetadata({
          ...lineage,
          durationMs: Math.max(0, nowMs() - startTime),
          result: finalResult,
          steps: live.steps(),
        });
        if (!ofRun && this.parent.budget) chargeBudgetUsage(this.parent, metadata.usage);
        // Cancelled after its run had ended, while the result was not yet recorded: it is still a cancelled task.
        cancelled = Boolean(active.cancelled) || abortController.signal.aborted;
        if (cancelled) {
          const message = String((abortController.signal.reason as Error | undefined)?.message ?? "Worker cancelled");
          const errorText = `Error in worker ${meta.id}: ${message}`;
          live.fail(message);
          record = this.writeRecord(taskId, () =>
            store?.markCancelled(taskId, { error: message, timing: finalResult.timing })
          );
          settledReply = {
            id: meta.id,
            taskId,
            text: errorText,
            error: message,
            metadata: Object.assign(metadata, { isError: true, error: message, text: errorText }),
          };
        } else {
          live.finish(finalResult);
          record = this.writeRecord(taskId, () =>
            store?.markCompleted(taskId, { text: reply, metadata }, { timing: finalResult.timing })
          );
          settledReply = { id: meta.id, taskId, text: reply, metadata };
        }
      } catch (err) {
        run.close(true);
        const message = err instanceof Error ? err.message : String(err);
        cancelled = Boolean(active.cancelled);
        if (onSettle) {
          try {
            await onSettle();
          } catch {
            // why: teardown/absorption errors never override the worker failure itself.
          }
        }
        live.fail(message);
        const partialTiming = (err as { partial?: { timing?: import("../types/timing.ts").RunTimingTrace } })?.partial
          ?.timing;
        const errorText = `Error in worker ${meta.id}: ${message}`;
        const metadata = workerMetadata({
          ...lineage,
          durationMs: Math.max(0, nowMs() - startTime),
          error: message,
          errorText,
          steps: live.steps(),
          ...(partialTiming ? { timing: partialTiming } : {}),
        });
        if (!ofRun && this.parent.budget) chargeBudgetUsage(this.parent, metadata.usage);
        record = this.writeRecord(taskId, () =>
          cancelled
            ? store?.markCancelled(taskId, { error: message, ...(partialTiming ? { timing: partialTiming } : {}) })
            : store?.markFailed(taskId, message, {
                result: { text: errorText, metadata },
                ...(partialTiming ? { timing: partialTiming } : {}),
              })
        );
        settledReply = { id: meta.id, taskId, text: errorText, error: message, metadata };
      } finally {
        params.signal?.removeEventListener("abort", onExternalAbort);
        abortController.signal.removeEventListener("abort", onControllerAbort);
        entry.busy = false;
        if (entry.active === active) entry.active = undefined;
      }
      entry.lastReply = settledReply;
      this.emitCompletion({
        reply: settledReply,
        taskId,
        workerName: meta.name,
        kind,
        ...(params.callId ? { callId: params.callId } : {}),
        ...(params.wake !== undefined ? { wake: params.wake } : {}),
        ...(target ? { sessionId: target } : {}),
        record,
        cancelled,
      });
      return settledReply;
    })();

    active.promise = promise;
    return {
      id: meta.id,
      taskId,
      name: meta.name,
      ...(meta.role ? { role: meta.role } : {}),
      sessionId: meta.sessionId,
      trackingId: live.displayId,
      tools: [...meta.tools],
      status: "running",
      text: `[worker ${meta.id}] started in background (task ${taskId}).`,
    };
  }
}
