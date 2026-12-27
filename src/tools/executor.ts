import type { ToolDefinition, ToolCallRecord, ToolResultRecord, ToolExecutionContext } from "../types/tool.ts";
import type { ToolAttemptTiming, ToolCallStatus, ToolCallTimingTrace } from "../types/timing.ts";
import { noop } from "../utils/noop.ts";
import { elapsedSince, monotonicNowMs, roundDurationMs } from "../session/timing.ts";
import { raceAbort } from "../utils/abort.ts";
import { makeMediaPart, mediaValueOf } from "../utils/media-part.ts";
import { setOwn, toJsonSafe } from "../utils/serialization.ts";
import { ConfigError, ToolError } from "../types/errors.ts";
import { isTransientError } from "../utils/errors.ts";
import { isSubagentResult, makeSubagentResult } from "./subagent-result.ts";
import { isToolContent, type ToolContent } from "./tool-content.ts";
import { normalizeMediaInput, type MediaDownload } from "../utils/media.ts";
import { assertPathAllowed, isLocalPathInput } from "../utils/safe-io.ts";
import type { ContentPart } from "../types/message.ts";
import { DEFAULT_PROMPTS, fillPrompt, type Prompts } from "../prompts/prompts.ts";
import { isTruncatedArguments } from "../types/tool.ts";
import { telemetryBus } from "../telemetry.ts";
import type { ToolLogWriter } from "../session/tool-log.ts";
import type { AgentHooks } from "../types/agent.ts";
import { BACKGROUND_ARG, TOOL_IDENTITY } from "./tool.ts";
import { validateJsonSchema, zodToJsonSchema } from "./schema.ts";
import { isTimerDelay } from "../utils/timer.ts";

/** A `background: true` call that passed its checks and now runs on its own. */
export interface BackgroundToolTask {
  /** Its final result, after `afterTool`. */
  done: Promise<ToolResultRecord>;
  cancel: (reason: string) => void;
}

/** Takes over a background call and returns the task id the model is told. */
export type BackgroundToolLauncher = (
  call: { id: string; name: string; arguments: unknown },
  task: BackgroundToolTask
) => string;

export interface ExecuteToolsOptions {
  tools: Record<string, ToolDefinition>;
  toolCalls: ToolCallRecord[];
  agentName?: string;
  parallel?: boolean;
  signal?: AbortSignal;
  sessionId?: string;
  /** The refusal texts shown to the model (`AgentConfig.prompts`); the shipped ones when unset. */
  prompts?: Pick<Prompts, "toolTruncatedArguments" | "toolNotFound" | "toolSchemaError" | "backgroundStarted">;
  /** Set when this Agent can receive a result later; without it a `background: true` tool runs like any other. */
  background?: BackgroundToolLauncher;
  /** The agent's `beforeTool` / `afterTool` hooks (see `AgentConfig.hooks`). */
  hooks?: Pick<AgentHooks, "beforeTool" | "afterTool">;
  /** `AgentConfig.fileAccess.roots`: a local path in media a tool returns with `toolContent` must be inside one of them (unset: no check). */
  fileRoots?: readonly string[];
  /** The Agent's `fetch`, used to download a media URL in a `toolContent` result (the global `fetch` when unset). */
  fetch?: typeof fetch;
  /** Called the moment EACH call finishes (before the whole batch does), so a caller can save a result before the next tool is done. Never throws into the run. */
  onResult?: (result: ToolResultRecord) => void;
  /** Opens the log file of one call (only when the Agent persists to a folder); the executor writes its steps into it and `ctx.log` writes through it. */
  openToolLog?: (call: ToolCallRecord, sessionId: string | undefined) => ToolLogWriter | undefined;
  /** Forwards live sub-agent deltas (realtime worker thinking/text) to the caller, each with the id of the tool call that started the worker. */
  onSubagentEvent?: (event: {
    trackingId: string;
    toolCallId?: string;
    delta?: string;
    thinkingDelta?: string;
    partialText?: string;
    partialThinking?: string;
  }) => void;
}

const DEFAULT_TOOL_CONCURRENCY = 8;

// Wall-clock milliseconds; in: the executor's timing, out: a number.
// What a tool or fetch error may carry; the executor reads these fields off a caught value (type `unknown` otherwise).
interface ThrownError {
  message?: string;
  name?: string;
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  toolTimeout?: boolean;
  context?: { progress?: unknown };
}

function nowMs(): number {
  return Date.now();
}

// Milliseconds since `start`, at least 1 so a result never reports 0; in: result records, out: durationMs.
function elapsedMs(start: number): number {
  return Math.max(1, nowMs() - start);
}

// A finite number >= 0 from a number or numeric string option, else undefined; in: tool options, out: timeout and limits.
function numericOption(value: number | string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

// numericOption rounded down to a whole number; in: tool options, out: attempts, concurrency and char caps.
function integerOption(value: number | string | undefined): number | undefined {
  const parsed = numericOption(value);
  return parsed === undefined ? undefined : Math.floor(parsed);
}

/** Normalizes a tool name for case/format-insensitive matching (shared with delegation grants). */
export function normalizeToolName(name: string): string {
  return name
    .trim()
    .replace(/^(?:functions?|tools?)\./i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();
}

// Thrown by `ctx.stop(reason)` to unwind the tool's code at once; the executor turns it into a stopped result and never retries it.
class ToolStopSignal extends Error {
  constructor() {
    super("The tool ended the run with ctx.stop()");
    this.name = "ToolStopSignal";
  }
}

/** Default cap for string tool results kept for model context. */
const DEFAULT_MAX_RESULT_CHARS = 20000;

/** Identical-call repeats blocked once the per-fingerprint count reaches this. */
const REPEAT_BLOCK_THRESHOLD = 3;

/**
 * True when a tool call carries only the `{ __truncated_raw: string }` marker
 * produced by `parseStreamedToolArguments` when streamed JSON chunks never
 * parsed to an object (truncated/incomplete arguments). Such calls must NOT
 * execute: the model must retry with complete JSON. The marker key is not a
 * plausible parameter name, so tools with a real `raw` parameter are unaffected.
 *
 * @example `if (isTruncatedToolCall(call)) return truncatedError(call);`
 */
export function isTruncatedToolCall(call: ToolCallRecord): boolean {
  return isTruncatedArguments(call?.arguments);
}

/**
 * Throws {@link ConfigError} when two distinct tool entries normalize to the
 * same name (case/format-insensitive via {@link normalizeToolName}), which
 * would otherwise make model tool calls ambiguous.
 */
export function assertNoToolCollisions(tools: Record<string, ToolDefinition>): void {
  if (!tools) return;
  const seen = new Map<string, string>();
  for (const [key, definition] of Object.entries(tools)) {
    const declared = definition?.name || key;
    for (const candidate of new Set([key, declared])) {
      const normalized = normalizeToolName(candidate);
      const previous = seen.get(normalized);
      if (previous !== undefined && previous !== key) {
        throw new ConfigError(
          `Tool name collision: '${previous}' and '${key}' both normalize to '${normalized}'. Rename one tool so model calls are unambiguous.`
        );
      }
      seen.set(normalized, key);
    }
  }
}

/**
 * `scheme://user:pass@`. It must stay linear on any text, since an error message can echo megabytes: the scheme has a
 * length cap (a longer one still matches from its tail), and the user part never runs past the next `://`.
 */
const URL_CREDENTIALS = /([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)(?:(?!:\/\/)[^\s"'`@])+@/g;

/** Redacts `scheme://user:pass@` credentials. The only scrub applied to telemetry-bus error detail. */
function redactUrlCredentials(message: string): string {
  return message.includes("://") ? message.replace(URL_CREDENTIALS, "$1[redacted]@") : message;
}

/**
 * An absolute path in an error message: a `file:` URL, a UNC path (`\\\\server\\share`), a drive path (`C:\\` or `C:/`),
 * or a POSIX path (`/tmp/...`) where a path can begin (after a space, quote, bracket, `=`, `,`, `;` or `:`; never `//`,
 * so a web URL and its path are kept). A path ends at a space, quote, bracket or `:` (a `:12:5` position stays).
 */
const ABSOLUTE_PATH =
  /\bfile:[^\s"'`<>)\]},;]+|\\\\[^\s"'`<>\\]+\\[^\s"'`<>:;,)\]}]*|\b[A-Za-z]:[\\/][^\s"'`<>:;,)\]}]*|(?<=^|[\s"'`([{=<>,;:])\/(?!\/)[^\s"'`<>:;,)\]}]+/gi;

/**
 * Redacts secrets and machine-local details from an error message before it
 * is sent back to the model: credentials in URLs/connection strings
 * (`scheme://...@` → `scheme://[redacted]@`) and every absolute file path
 * (POSIX, Windows, UNC and `file:` → `[redacted-path]`).
 */
function sanitizeErrorMessage(message: string): string {
  return redactUrlCredentials(message).replace(ABSOLUTE_PATH, "[redacted-path]");
}

// The tool's `maxResultChars` (`Infinity` = no cap) or the 20000 default; in: runSingle, out: the cap on a result kept for the model.
function resultCharLimit(toolDef: ToolDefinition): number {
  if (Number(toolDef.maxResultChars) === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  const configured = integerOption(toolDef.maxResultChars);
  return configured && configured > 0 ? configured : DEFAULT_MAX_RESULT_CHARS;
}

/** The JSON schema text of each Zod `input`, made once: what a schema error shows the model as the expected parameters. */
const expectedSchemas = new WeakMap<object, string>();

// The tool's parameters as JSON for a schema error, at most 800 characters: its `parameters`, else its Zod `input` converted (cached); in: runSingle, out: the `{{expected}}` of toolSchemaError.
function expectedParameters(toolDef: ToolDefinition): string | undefined {
  if (toolDef.parameters && typeof toolDef.parameters === "object")
    return JSON.stringify(toolDef.parameters).slice(0, 800);
  const input = toolDef.input;
  if (!input || typeof input !== "object") return undefined;
  let text = expectedSchemas.get(input);
  if (text === undefined) {
    try {
      text = JSON.stringify(zodToJsonSchema(input)).slice(0, 800);
    } catch {
      text = ""; // a schema that cannot be converted: the error text alone still tells the model what is wrong
    }
    expectedSchemas.set(input, text);
  }
  return text || undefined;
}

// Cuts a string to the limit (never splitting a UTF-16 surrogate pair) and appends a `[Truncated: ...]` note; in: runSingle, out: the capped result.
function truncateResultString(value: string, limit: number): string {
  if (value.length <= limit) return value;
  let end = limit;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--; // keep emoji surrogate pairs whole
  }
  return value.slice(0, end) + `\n[Truncated: showing ${end} of ${value.length} chars]`;
}

/**
 * Scrubs Error-shaped values ANYWHERE in a JSON-safe tool result before it
 * reaches model context: `stack` is dropped (stack frames carry absolute
 * server paths) and every string inside an error object (including nested
 * `path`, `url`, `cause`, ...) is passed through {@link sanitizeErrorMessage}
 * (credentials in URLs, absolute paths). Non-error data is untouched.
 */
function scrubErrors(value: unknown, depth = 0, inError = false): unknown {
  if (typeof value === "string") return inError ? sanitizeErrorMessage(value) : value;
  if (!value || typeof value !== "object" || depth > 32) return value;
  if (Array.isArray(value)) return value.map((v) => scrubErrors(v, depth + 1, inError));
  const record = value as Record<string, unknown>;
  const errorShaped = typeof record.name === "string" && typeof record.message === "string" && "stack" in record;
  const scrubStrings = inError || errorShaped;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(record)) {
    if (errorShaped && key === "stack") continue;
    setOwn(out, key, scrubErrors(v, depth + 1, scrubStrings));
  }
  return out;
}

/** Stable serialization for repeat-guard fingerprints (key order independent). */
function stableSerialize(value: unknown, seen = new Set<unknown>()): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableSerialize(item, seen)).join(",")}]`;
    }
    const record = value as Record<string, unknown>;
    const body = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key], seen)}`)
      .join(",");
    return `{${body}}`;
  } finally {
    seen.delete(value);
  }
}

/** Fingerprint identifying an identical tool call (name + canonical args). */
export function toolCallFingerprint(call: ToolCallRecord): string {
  return `${normalizeToolName(call.name)}\u0000${stableSerialize(call.arguments ?? {})}`;
}

/**
 * Whether a tool definition allows identical repeats across consecutive
 * turns. Explicit `repeatable` wins; otherwise idempotent tools default to
 * repeatable, side-effecting tools do not.
 */
export function isRepeatableTool(toolDef: ToolDefinition): boolean {
  const explicit = toolDef.repeatable;
  if (typeof explicit === "boolean") return explicit;
  return toolDef.idempotent === true;
}

/** Whether a tool may be run again after a crash cut its call off (`replay: "safe"` or `idempotent: true`). */
export function isReplaySafe(toolDef: ToolDefinition | undefined): boolean {
  return !!toolDef && (toolDef.replay === "safe" || toolDef.idempotent === true);
}

/**
 * Repeat-guard helper for the agent loop (which owns consecutive-turn state).
 * Tracks per-fingerprint occurrence counts in `countMap`: a first sighting
 * records count 1 and never blocks; a fingerprint already present in
 * `fingerprints` (the previous turn's set) increments and blocks once the
 * count reaches {@link REPEAT_BLOCK_THRESHOLD} (3). Callers must skip this
 * check for repeatable tools (see {@link isRepeatableTool}); this helper
 * itself stays tool-agnostic.
 */
export function shouldBlockRepeat(
  fingerprints: Set<string>,
  call: ToolCallRecord,
  countMap: Map<string, number>
): boolean {
  const fingerprint = toolCallFingerprint(call);
  if (!fingerprints.has(fingerprint)) {
    if (!countMap.has(fingerprint)) countMap.set(fingerprint, 1);
    return false;
  }
  const next = (countMap.get(fingerprint) ?? 1) + 1;
  countMap.set(fingerprint, next);
  return next >= REPEAT_BLOCK_THRESHOLD;
}

/**
 * Builds the synthetic blocked result for a repeat-guarded call. The
 * machine-readable code lives in the result's `errorCode` while the human
 * prefix keeps plain-string consumers working.
 */
export function makeRepeatBlockedResult(
  call: ToolCallRecord,
  template: string = DEFAULT_PROMPTS.toolRepeatBlocked
): ToolResultRecord {
  const message = fillPrompt(template, { tool: call.name });
  const now = nowMs();
  return {
    id: call.id,
    name: call.name,
    result: { message, errorCode: "repeat_blocked" },
    isError: true,
    durationMs: 1,
    timing: {
      id: call.id,
      name: call.name,
      startedAt: now,
      endedAt: now,
      durationMs: 0,
      attempts: [],
      status: "blocked",
    },
  };
}

/** Error detail for the telemetry bus (developer channel): full message, code, status, stack and cause chain; only URL credentials are redacted. */
function describeError(err: unknown, depth = 0): Record<string, unknown> {
  const e = (err ?? {}) as Record<string, unknown>;
  const text = (v: unknown): string | undefined => (typeof v === "string" ? redactUrlCredentials(v) : undefined);
  return {
    name: typeof e.name === "string" ? e.name : typeof err,
    message: text(e.message) ?? text(String(err)),
    ...(e.code !== undefined ? { code: e.code } : {}),
    ...(e.status !== undefined || e.statusCode !== undefined ? { status: e.status ?? e.statusCode } : {}),
    ...(e.retryable === true || e.transient === true ? { retryable: true } : {}),
    ...(text(e.stack) ? { stack: text(e.stack) } : {}),
    ...(e.cause !== undefined && depth < 4 ? { cause: describeError(e.cause, depth + 1) } : {}),
  };
}

/**
 * Emits one tool lifecycle event on the telemetry bus (`tool.<phase>`). The bus
 * delivers synchronously, so a developer sink that appends to disk leaves a
 * crash-proof trace: a `call_started` with no ending event means "in flight at
 * the crash", and the last `progress` shows how far it got.
 */
export function traceToolEvent(
  phase: string,
  level: "info" | "warn" | "error",
  call: { id: string; name: string },
  scope: { agentName?: string; sessionId?: string },
  data: Record<string, unknown> = {}
): void {
  telemetryBus.emit({
    code: `tool.${phase}`,
    message: `[Agent Accelerator] tool ${call.name} (${call.id}): ${phase}`,
    level,
    data: { toolCallId: call.id, toolName: call.name, agentName: scope.agentName, sessionId: scope.sessionId, ...data },
  });
}

// Scrubbed, JSON-safe value capped to `max` serialized characters for logs and events; in: progress and event tracing, out: a value or a truncated string.
function capJson(value: unknown, max = 2000): unknown {
  const safe = scrubErrors(toJsonSafe(value));
  const json = JSON.stringify(safe);
  return typeof json === "string" && json.length > max ? `${json.slice(0, max)}…[truncated]` : safe;
}

// Edit distance between two strings; in: resolveTool's did-you-mean, out: a number.
function levenshtein(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j]!;
      row[j] = a[i - 1] === b[j - 1] ? previous : Math.min(previous + 1, row[j - 1]! + 1, current + 1);
      previous = current;
    }
  }
  return row[b.length]!;
}

interface ResolvedTool {
  definition?: ToolDefinition;
  name: string;
  suggestion?: string;
}

// Finds the tool a call names (exact, then case/format-insensitive), else suggests the closest name; in: runSingle and findToolDefinition, out: ResolvedTool.
export function resolveTool(tools: Record<string, ToolDefinition>, requestedName: string): ResolvedTool {
  const direct = Object.hasOwn(tools, requestedName) ? tools[requestedName] : undefined; // not an inherited member such as `constructor`
  if (direct) return { definition: direct, name: direct.name || requestedName };

  const normalized = normalizeToolName(requestedName);
  const entries = Object.entries(tools);
  for (const [key, definition] of entries) {
    const declared = definition.name || key;
    if (normalizeToolName(key) === normalized || normalizeToolName(declared) === normalized) {
      return { definition, name: declared };
    }
  }

  let best: { name: string; distance: number } | undefined;
  for (const [key, definition] of entries) {
    const declared = definition.name || key;
    const distance = levenshtein(normalized, normalizeToolName(declared));
    if (!best || distance < best.distance) best = { name: declared, distance };
  }
  const threshold = Math.max(2, Math.floor(normalized.length * 0.35));
  return {
    name: requestedName,
    suggestion: best && best.distance <= threshold ? best.name : undefined,
  };
}

/** Finds a tool definition by exact or case/format-insensitive name (no suggestion logic). */
export function findToolDefinition(tools: Record<string, ToolDefinition>, name: string): ToolDefinition | undefined {
  return resolveTool(tools, name).definition;
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<{
    resolve: (release: () => void) => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  constructor(private readonly limit: number) {}

  // Takes a slot (immediately if free, else waits in line), rejecting if the run aborts first; in: runSingle, out: a release function.
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new Error("Tool execution aborted"));
    if (this.limit === Number.POSITIVE_INFINITY || this.active < this.limit) {
      this.active++;
      return Promise.resolve(() => this.release());
    }
    return new Promise((resolve, reject) => {
      const waiter: {
        resolve: (release: () => void) => void;
        reject: (error: Error) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = { resolve, reject, signal };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error("Tool execution aborted"));
      };
      waiter.onAbort = onAbort;
      this.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  // Frees a slot and hands it to the next live waiter, dropping aborted ones; in: the function acquire returned, out: the next waiter's grant.
  private release(): void {
    this.active = Math.max(0, this.active - 1);
    for (let waiter = this.waiters.shift(); waiter; waiter = this.waiters.shift()) {
      if (waiter.signal?.aborted) {
        waiter.reject(new Error("Tool execution aborted"));
        continue;
      }
      this.active++;
      // The waiter is leaving the queue: drop its abort listener so long-lived
      // session signals don't accumulate one listener per queued tool call.
      if (waiter.onAbort) waiter.signal?.removeEventListener("abort", waiter.onAbort);
      waiter.resolve(() => this.release());
      return;
    }
  }
}

/** The slots of each tool that sets `maxConcurrency`, for the whole process, keyed by tool identity and limit so copies with different limits do not override each other. */
const toolSlots = new WeakMap<object, Map<number, Semaphore>>();

// The slots a tool's calls share for its `maxConcurrency`, created on first use; undefined for a tool without `maxConcurrency`; in: runSingle, out: the semaphore.
function toolSlotsOf(def: ToolDefinition): Semaphore | undefined {
  const limit = integerOption(def.maxConcurrency);
  if (!limit || limit <= 0) return undefined;
  const key: unknown = Reflect.get(def, TOOL_IDENTITY) ?? def.execute;
  if (!key || (typeof key !== "object" && typeof key !== "function")) return undefined;
  let byLimit = toolSlots.get(key);
  if (!byLimit) toolSlots.set(key, (byLimit = new Map<number, Semaphore>()));
  let slots = byLimit.get(limit);
  if (!slots) byLimit.set(limit, (slots = new Semaphore(limit)));
  return slots;
}

// Acquires a per-tool concurrency slot, bounding the wait by `timeoutMs` when set so one stuck call cannot freeze every later call forever; in: runSingle, out: the release function.
async function acquireToolSlot(
  slots: Semaphore,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined
): Promise<() => void> {
  if (!isTimerDelay(timeoutMs)) return slots.acquire(signal);
  const controller = new AbortController();
  const forward = () => controller.abort(signal?.reason);
  if (signal?.aborted) forward();
  else signal?.addEventListener("abort", forward, { once: true });
  let timedOutWait = false;
  const timer = setTimeout(() => {
    timedOutWait = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await slots.acquire(controller.signal);
  } catch (err) {
    if (timedOutWait && !signal?.aborted) {
      throw Object.assign(new Error(`Timed out waiting for a free tool slot after ${timeoutMs}ms`), {
        code: "ETIMEDOUT",
        transient: true,
        toolTimeout: true,
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", forward);
  }
}

// Waits the retry backoff, rejecting `Tool execution aborted` as soon as the run aborts; in: runSingle's retry loop, out: nothing.
function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("Tool execution aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

// What an abandoned tool wait fails with.
const stopped = (): Error => new Error("Tool execution aborted");

// One attempt of a tool: runs it, raced against the run's abort and the per-attempt timeout (which also aborts the tool's signal), calls `onSettled` (the release of its `maxConcurrency` slot) only when the tool's own work ends, and reports whether it settled via `onStarted`; in: runSingle, out: the tool's result or a thrown timeout/abort.
async function executeAttempt(
  toolDef: ToolDefinition,
  parsedInput: unknown,
  context: ToolExecutionContext,
  timeoutMs: number | undefined,
  onSettled?: () => void,
  onStarted?: (state: { settled: boolean }) => void
): Promise<unknown> {
  // Starts the tool's own work; `onSettled` runs when that work really ends, also after a timeout or an abort stopped waiting for it.
  const start = (ctx: ToolExecutionContext): Promise<unknown> => {
    const state = { settled: false };
    onStarted?.(state);
    const running = (async () => toolDef.execute(parsedInput as never, ctx))();
    const finish = (): void => {
      state.settled = true;
      onSettled?.();
    };
    running.then(finish, finish);
    return running;
  };
  if (!isTimerDelay(timeoutMs)) return raceAbort(start(context), context.signal, stopped); // off: unset, 0, Infinity, or longer than a timer can wait
  return executeWithTimeout(start, context, timeoutMs);
}

// Runs one attempt against `timeoutMs`: the tool's signal aborts when the time is up or the run aborts; in: executeAttempt, out: the tool's result or a timeout error.
async function executeWithTimeout(
  start: (ctx: ToolExecutionContext) => Promise<unknown>,
  context: ToolExecutionContext,
  timeoutMs: number
): Promise<unknown> {
  const controller = new AbortController();
  const parentAbort = () => controller.abort();
  context.signal?.addEventListener("abort", parentAbort, { once: true });
  const executionContext = { ...context, signal: controller.signal };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startedAt = nowMs();
  const makeTimeoutError = () => {
    return Object.assign(new Error(`Tool execution timed out after ${timeoutMs}ms`), {
      code: "ETIMEDOUT",
      transient: true,
      toolTimeout: true,
    });
  };
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(makeTimeoutError());
      }, timeoutMs);
    });
    const result = await Promise.race([raceAbort(start(executionContext), context.signal, stopped), timeout]);
    // A resolved promise can beat a timer callback even when the event loop
    // has already crossed the deadline. Enforce the wall-clock deadline too.
    if (nowMs() - startedAt >= timeoutMs) {
      controller.abort();
      throw makeTimeoutError();
    }
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    context.signal?.removeEventListener("abort", parentAbort);
  }
}

// Turns a `toolContent` result into its text (what every provider sees) and its media as inline data URLs (what Google also sends); a local path is read only inside `fileRoots` when the agent sets them (a refused path throws, and the call becomes an error result); a URL is downloaded with the Agent's `fetch` and stops with the run's signal; in: runSingle for a branded tool result, out: the result record's `result` and `parts`.
async function resolveToolContent(
  content: ToolContent,
  charLimit: number,
  fileRoots: readonly string[] | undefined,
  download: MediaDownload
): Promise<{ text: string; parts: ContentPart[] }> {
  const texts: string[] = [];
  const parts: ContentPart[] = [];
  const kinds: string[] = [];
  for (const raw of content.parts) {
    const part = typeof raw === "string" ? ({ type: "text", text: raw } as const) : raw;
    if (part.type === "text") {
      texts.push(part.text);
      continue;
    }
    const value = mediaValueOf(part);
    if (fileRoots && isLocalPathInput(value)) await assertPathAllowed(value, fileRoots);
    const media = await normalizeMediaInput(value, (part as { mimeType?: string }).mimeType, download);
    const filename = (part as { filename?: string }).filename;
    const resolution = part.type === "image" || part.type === "video" ? part.resolution : undefined;
    parts.push(makeMediaPart(part.type, media.dataUrl, { mimeType: media.mimeType, filename, resolution }));
    kinds.push(media.mimeType);
  }
  const text = texts.join("\n") || (kinds.length > 0 ? `[media result: ${kinds.join(", ")}]` : "null");
  return { text: truncateResultString(text, charLimit), parts };
}

// Runs the `afterTool` hook on one finished call: it may replace the result (which drops the old media), the media (`parts`) and/or `isError` (a delegation envelope keeps its brand and worker metadata); a failing hook keeps the original result and warns on the bus; in: runAndReport, out: the result record that is journaled and shown to the model.
async function applyAfterTool(
  hook: NonNullable<AgentHooks["afterTool"]>,
  call: ToolCallRecord,
  result: ToolResultRecord,
  ctx: { agentName?: string; sessionId?: string; signal?: AbortSignal }
): Promise<ToolResultRecord> {
  try {
    const decision = await hook({ id: call.id, name: call.name, arguments: call.arguments }, { ...result }, ctx);
    if (!decision || typeof decision !== "object") return result;
    const next: ToolResultRecord = { ...result };
    if ("result" in decision && decision.result !== undefined) {
      next.result = isSubagentResult(result.result)
        ? makeSubagentResult(
            typeof decision.result === "string" ? decision.result : String(JSON.stringify(decision.result)),
            result.result._subagentMetadata,
            result.result.isError === true,
            result.result._background
          )
        : decision.result;
      delete next.parts; // a replaced result never sends the old pictures (a hook that redacts a result redacts them too)
    }
    if (Array.isArray(decision.parts)) {
      if (decision.parts.length > 0) next.parts = decision.parts;
      else delete next.parts;
    }
    if (typeof decision.isError === "boolean") next.isError = decision.isError;
    return next;
  } catch (err) {
    telemetryBus.emitWarning(
      "hook.error",
      `[Agent Accelerator] The afterTool hook failed for ${call.name} (${call.id}); the original result is kept: ${err instanceof Error ? err.message : String(err)}`,
      { toolCallId: call.id, toolName: call.name, hook: "afterTool" }
    );
    return result;
  }
}

/**
 * Executes one or more tool calls in parallel or sequence, handling errors safely
 */
/**
 * Executes model tool calls with validation, timeout, retry, serialization, and bounded concurrency.
 *
 * @example `const results = await executeToolCalls({ tools, toolCalls });`
 */
export async function executeToolCalls(options: ExecuteToolsOptions): Promise<ToolResultRecord[]> {
  const {
    tools,
    toolCalls,
    agentName,
    parallel = true,
    signal,
    sessionId,
    onSubagentEvent,
    onResult,
    openToolLog,
    prompts = DEFAULT_PROMPTS,
    hooks,
    fileRoots,
    fetch: fetchImpl,
    background,
  } = options;
  assertNoToolCollisions(tools);
  const globalSemaphore = new Semaphore(DEFAULT_TOOL_CONCURRENCY);

  const scope = { agentName, sessionId };
  const hookCtx = { agentName, sessionId, signal };
  const runSingle = async (
    call: ToolCallRecord,
    log: ToolLogWriter | undefined,
    callStartMono: number,
    signal: AbortSignal | undefined,
    onItsOwn?: () => void
  ): Promise<ToolResultRecord> => {
    const startTime = nowMs();
    let beforeToolHookMs: number | undefined;
    let concurrencyWaitMs: number | undefined;
    const attemptTimings: ToolAttemptTiming[] = [];
    let resolvedName = call.name;
    const buildTiming = (status: ToolCallStatus, backgroundTaskId?: string): ToolCallTimingTrace => ({
      id: call.id,
      name: resolvedName,
      startedAt: startTime,
      endedAt: nowMs(),
      durationMs: elapsedSince(callStartMono),
      ...(beforeToolHookMs !== undefined ? { beforeToolHookMs } : {}),
      ...(concurrencyWaitMs !== undefined ? { concurrencyWaitMs: roundDurationMs(concurrencyWaitMs) } : {}),
      attempts: attemptTimings,
      status,
      ...(backgroundTaskId ? { backgroundTaskId } : {}),
    });
    // Every lifecycle step goes to the telemetry bus AND this call's log file.
    const trace = (phase: string, level: "info" | "warn" | "error", data: Record<string, unknown> = {}): void => {
      traceToolEvent(phase, level, call, scope, data);
      log?.write({ phase, level, ...data });
    };
    log?.write({ phase: "input", name: call.name, input: toJsonSafe(call.arguments) });
    let callArguments = call.arguments; // what the tool runs with: the model's arguments, or what `beforeTool` changed them to
    // Latest `ctx.emit({ type: "progress", ... })` snapshot: what the tool had finished before any failure.
    let progress: unknown;
    let attempts = 0;
    let timedOut = false;

    // Truncated streamed arguments: the `__truncated_raw` marker means the
    // provider's partial JSON never parsed. Never execute or overwrite wire
    // finishReason here — return a synthetic error so the model retries with
    // complete JSON.
    if (isTruncatedToolCall(call)) {
      trace("call_blocked", "warn", { reason: "truncated_arguments" });
      return {
        id: call.id,
        name: call.name,
        result: fillPrompt(prompts.toolTruncatedArguments, { tool: call.name }),
        isError: true,
        durationMs: elapsedMs(startTime),
        timing: buildTiming("blocked"),
      };
    }

    const resolved = resolveTool(tools, call.name);
    const toolDef = resolved.definition;

    if (!toolDef) {
      trace("call_blocked", "warn", { reason: "tool_not_found", suggestion: resolved.suggestion });
      const suggestion = resolved.suggestion ? ` Did you mean '${resolved.suggestion}'?` : "";
      return {
        id: call.id,
        name: call.name,
        result: fillPrompt(prompts.toolNotFound, { tool: call.name, suggestion }),
        isError: true,
        durationMs: elapsedMs(startTime),
        timing: buildTiming("blocked"),
      };
    }
    resolvedName = resolved.name;

    let releaseGlobal: (() => void) | undefined;
    let releaseSlot: (() => void) | undefined; // a `maxConcurrency` slot not yet handed to a running attempt
    let executionStartTime = startTime;
    // Set by `ctx.stop(reason)`: the call's result becomes the reason and the run ends after this batch.
    let stopReason: string | undefined;
    const charLimit = resultCharLimit(toolDef);
    const stoppedResult = (): ToolResultRecord => {
      trace("call_stopped", "warn", { reason: stopReason, attempts, durationMs: elapsedMs(executionStartTime) });
      return {
        id: call.id,
        name: resolved.name,
        result: truncateResultString(stopReason ?? "", charLimit),
        isError: false,
        stopped: true,
        durationMs: elapsedMs(executionStartTime),
        timing: buildTiming("stopped"),
      };
    };

    try {
      if (signal?.aborted) {
        throw new Error("Tool execution aborted");
      }

      // `beforeTool`: may refuse the call or change its arguments; it fails closed (a throwing hook blocks) and runs before a concurrency slot is taken, so a slow approval holds none.
      if (hooks?.beforeTool) {
        const beforeStartMono = monotonicNowMs();
        let decision: Awaited<ReturnType<NonNullable<typeof hooks.beforeTool>>>;
        try {
          decision = await raceAbort(
            Promise.resolve(hooks.beforeTool({ id: call.id, name: resolved.name, arguments: callArguments }, hookCtx)),
            signal,
            stopped
          );
        } catch (hookError) {
          if (signal?.aborted) {
            beforeToolHookMs = elapsedSince(beforeStartMono);
            throw hookError;
          }
          decision = {
            block: `the beforeTool hook failed: ${sanitizeErrorMessage(String((hookError as Error)?.message ?? hookError))}`,
          };
        }
        beforeToolHookMs = elapsedSince(beforeStartMono);
        if (decision && "block" in decision) {
          const reason = String(decision.block || "refused by a hook");
          trace("call_blocked", "warn", { reason: "hook_blocked", detail: reason });
          return {
            id: call.id,
            name: resolved.name,
            result: truncateResultString(`Blocked: ${reason}`, charLimit),
            isError: true,
            durationMs: elapsedMs(startTime),
            timing: buildTiming("blocked"),
          };
        }
        if (decision && "arguments" in decision) {
          if (!decision.arguments || typeof decision.arguments !== "object" || Array.isArray(decision.arguments)) {
            trace("call_blocked", "warn", { reason: "hook_blocked", detail: "invalid arguments from beforeTool" });
            return {
              id: call.id,
              name: resolved.name,
              result: "Blocked: the beforeTool hook returned arguments that are not an object.",
              isError: true,
              durationMs: elapsedMs(startTime),
              timing: buildTiming("blocked"),
            };
          }
          callArguments = decision.arguments;
          trace("event", "info", { event: { type: "arguments_rewritten_by_hook" } });
        }
      }

      const context: ToolExecutionContext = {
        toolCallId: call.id,
        agentName,
        signal,
        sessionId,
        ...(onSubagentEvent ? { onSubagentEvent: (event) => onSubagentEvent({ ...event, toolCallId: call.id }) } : {}),
        stop: (reason: string): never => {
          stopReason ??= String(reason);
          throw new ToolStopSignal();
        },
        log: (message, data) =>
          log?.write({ phase: "log", message, ...(data !== undefined ? { data: toJsonSafe(data) } : {}) }),
        emit: (event) => {
          if (event?.type === "progress") progress = event;
          trace(event?.type === "progress" ? "progress" : "event", "info", { event: capJson(event) });
        },
      };

      // Validate input if Zod schema is provided (supports async refine/transform via safeParseAsync)
      let parsedInput: unknown = callArguments;
      const inputSchema = toolDef.input as
        | {
            safeParse?: (v: unknown) => { success: boolean; data?: unknown; error?: { message: string } };
            safeParseAsync?: (v: unknown) => Promise<{ success: boolean; data?: unknown; error?: { message: string } }>;
          }
        | undefined;
      if (
        inputSchema &&
        (typeof inputSchema.safeParseAsync === "function" || typeof inputSchema.safeParse === "function")
      ) {
        const parseRes =
          typeof inputSchema.safeParseAsync === "function"
            ? await inputSchema.safeParseAsync(callArguments)
            : typeof inputSchema.safeParse === "function"
              ? inputSchema.safeParse(callArguments)
              : { success: true, data: callArguments };
        if (!parseRes.success) {
          const receivedKeys =
            callArguments && typeof callArguments === "object" && !Array.isArray(callArguments)
              ? Object.keys(callArguments as Record<string, unknown>).join(", ") || "(none)"
              : typeof callArguments;
          const expectedParams = expectedParameters(toolDef);
          const errorMsg = parseRes.error?.message ?? "Invalid tool input";
          const detail = truncateResultString(errorMsg, Math.min(2000, charLimit));
          const expected = expectedParams ? ` Expected parameters: ${expectedParams}.` : "";
          trace("call_blocked", "warn", { reason: "schema_validation", detail: detail });
          return {
            id: call.id,
            name: resolved.name,
            result: fillPrompt(prompts.toolSchemaError, { tool: resolved.name, detail, keys: receivedKeys, expected }),
            isError: true,
            durationMs: elapsedMs(startTime),
            timing: buildTiming("blocked"),
          };
        }
        parsedInput = parseRes.data;
      } else {
        const rawSchema =
          toolDef.parameters && typeof toolDef.parameters === "object"
            ? (toolDef.parameters as Record<string, unknown>)
            : toolDef.input && typeof toolDef.input === "object"
              ? (toolDef.input as unknown as Record<string, unknown>)
              : undefined;
        if (rawSchema) {
          const errors = validateJsonSchema(callArguments, rawSchema);
          if (errors.length > 0) {
            const receivedKeys =
              callArguments && typeof callArguments === "object" && !Array.isArray(callArguments)
                ? Object.keys(callArguments as Record<string, unknown>).join(", ") || "(none)"
                : typeof callArguments;
            const expectedParams = expectedParameters(toolDef);
            const detail = truncateResultString(errors.join("; "), Math.min(2000, charLimit));
            const expected = expectedParams ? ` Expected parameters: ${expectedParams}.` : "";
            trace("call_blocked", "warn", { reason: "schema_validation", detail });
            return {
              id: call.id,
              name: resolved.name,
              result: fillPrompt(prompts.toolSchemaError, {
                tool: resolved.name,
                detail,
                keys: receivedKeys,
                expected,
              }),
              isError: true,
              durationMs: elapsedMs(startTime),
              timing: buildTiming("blocked"),
            };
          }
        }
      }

      const configuredTries = integerOption(toolDef.maxAttempts);
      const isIdempotent = toolDef.idempotent === true;
      const maxAttempts = configuredTries && configuredTries > 0 ? configuredTries : isIdempotent ? 3 : 1;
      const timeoutMs = numericOption(toolDef.timeoutMs);
      // `maxConcurrency`: acquire the per-tool slot BEFORE the global batch slot so a waiting serial tool never blocks unrelated tools.
      const slots = toolSlotsOf(toolDef);
      if (slots && !onItsOwn) {
        const slotWaitStart = monotonicNowMs();
        releaseSlot = await acquireToolSlot(slots, signal, timeoutMs);
        concurrencyWaitMs = (concurrencyWaitMs ?? 0) + (monotonicNowMs() - slotWaitStart);
      }
      if (!onItsOwn) {
        const globalWaitStart = monotonicNowMs();
        releaseGlobal = await globalSemaphore.acquire(signal);
        concurrencyWaitMs = (concurrencyWaitMs ?? 0) + (monotonicNowMs() - globalWaitStart);
      }
      // A background call goes on by itself from here: it passed its checks, and it takes no batch slot.
      if (onItsOwn) {
        onItsOwn();
        if (slots) {
          const slotWaitStart = monotonicNowMs();
          releaseSlot = await acquireToolSlot(slots, signal, timeoutMs);
          concurrencyWaitMs = (concurrencyWaitMs ?? 0) + (monotonicNowMs() - slotWaitStart);
        }
      }
      // Telemetry starts when the tool body is about to run, excluding queue
      // wait and schema validation. Retries/backoff remain part of this call.
      executionStartTime = nowMs();
      let rawResult: unknown;
      let attempt = 0;
      trace("call_started", "info", { maxAttempts, timeoutMs });
      while (true) {
        attempt++;
        attempts = attempt;
        trace("attempt_started", "info", { attempt, maxAttempts });
        if (!releaseSlot && slots) {
          const retrySlotStart = monotonicNowMs();
          releaseSlot = await acquireToolSlot(slots, signal, timeoutMs); // a retry waits for a free slot again
          concurrencyWaitMs = (concurrencyWaitMs ?? 0) + (monotonicNowMs() - retrySlotStart);
        }
        const attemptStartWall = nowMs();
        const attemptStartMono = monotonicNowMs();
        let attemptState = { settled: true };
        try {
          const settled = releaseSlot;
          releaseSlot = undefined; // from here the attempt frees it when the tool's own work ends
          rawResult = await executeAttempt(toolDef, parsedInput, context, timeoutMs, settled, (s) => {
            attemptState = s;
          });
          attemptTimings.push({
            attempt,
            startedAt: attemptStartWall,
            durationMs: elapsedSince(attemptStartMono),
            status: stopReason !== undefined ? "stopped" : "ok",
          });
          break;
        } catch (caught) {
          const err = caught as ThrownError | undefined;
          const attemptAborted = signal?.aborted === true;
          const attemptStatus: ToolAttemptTiming["status"] = attemptAborted
            ? "aborted"
            : stopReason !== undefined
              ? "stopped"
              : err?.toolTimeout === true
                ? "timeout"
                : "error";
          attemptTimings.push({
            attempt,
            startedAt: attemptStartWall,
            durationMs: elapsedSince(attemptStartMono),
            status: attemptStatus,
          });
          if (attemptAborted) throw new Error("Tool execution aborted");
          if (stopReason !== undefined) throw err; // ctx.stop: not a failure, never retried
          timedOut = err?.toolTimeout === true;
          const blockedByLiveAttempt = timedOut && !attemptState.settled;
          const noTimeoutRetry = timedOut && (!configuredTries || configuredTries <= 0);
          const willRetry = isTransientError(err) && attempt < maxAttempts && !noTimeoutRetry && !blockedByLiveAttempt;
          trace("attempt_failed", "warn", {
            attempt,
            maxAttempts,
            willRetry,
            error: describeError(err),
            progress: capJson(progress),
          });
          if (!isTransientError(err) || attempt >= maxAttempts) throw err;
          // The executor's own per-attempt deadline (`err.toolTimeout`) is not retried by default (a network ETIMEDOUT still is).
          // Callers opt in with explicit `maxAttempts`, and we never start a second attempt while the previous one is still running.
          if (noTimeoutRetry || blockedByLiveAttempt) throw err;
          const delayMs = Math.min(30_000, 250 * 2 ** Math.min(attempt - 1, 7));
          trace("retry_scheduled", "info", { attempt, nextAttempt: attempt + 1, delayMs });
          await waitForRetry(delayMs, signal);
        }
      }

      if (stopReason !== undefined) return stoppedResult(); // the tool caught the stop signal but the run still stops

      // Undefined means "no value", serialized null-safe as "null" so model context stays valid JSON.
      // The log keeps the full result (the model gets a capped copy below).
      log?.write({ phase: "result", result: isSubagentResult(rawResult) ? rawResult.xml : toJsonSafe(rawResult) });
      const finishOk = (resultChars: number): void =>
        trace("call_succeeded", "info", { attempts: attempt, durationMs: elapsedMs(executionStartTime), resultChars });
      // Text and media from `toolContent`: the text is the result, the media rides in `parts` (inline data, set only here).
      if (isToolContent(rawResult)) {
        const { text, parts } = await resolveToolContent(rawResult, resultCharLimit(toolDef), fileRoots, {
          signal,
          fetch: fetchImpl,
        });
        finishOk(text.length);
        return {
          id: call.id,
          name: resolved.name,
          result: text,
          ...(parts.length > 0 ? { parts } : {}),
          isError: false,
          durationMs: elapsedMs(executionStartTime),
          timing: buildTiming("succeeded"),
        };
      }
      if (rawResult === undefined) {
        finishOk(4);
        return {
          id: call.id,
          name: resolved.name,
          result: "null",
          isError: false,
          durationMs: elapsedMs(executionStartTime),
          timing: buildTiming("succeeded"),
        };
      }
      // Branded delegation envelopes pass through untouched: JSON-safing would
      // strip the (symbol) brand the loop needs to trust their metadata.
      if (isSubagentResult(rawResult)) {
        const bg = rawResult._background;
        finishOk(rawResult.xml.length);
        return {
          id: call.id,
          name: resolved.name,
          result: rawResult,
          isError: rawResult.isError === true,
          durationMs: elapsedMs(executionStartTime),
          timing: buildTiming(bg?.status === "running" ? "background_started" : "succeeded", bg?.taskId),
        };
      }
      // Nested error stacks / absolute paths never reach model context.
      let safeResult = scrubErrors(toJsonSafe(rawResult));
      if (typeof safeResult === "string") {
        safeResult = truncateResultString(safeResult, charLimit);
      } else {
        // Structured results are capped by their serialized size too: a tool
        // returning 50k rows must not blow the context window (or the bill).
        // Oversized ones become a truncated JSON string with the usual marker.
        const json = JSON.stringify(safeResult);
        if (typeof json === "string" && json.length > charLimit) safeResult = truncateResultString(json, charLimit);
      }
      finishOk(typeof safeResult === "string" ? safeResult.length : (JSON.stringify(safeResult)?.length ?? 0));
      return {
        id: call.id,
        name: resolved.name,
        result: safeResult,
        isError: false,
        durationMs: elapsedMs(executionStartTime),
        timing: buildTiming("succeeded"),
      };
    } catch (caught) {
      const err = caught as ThrownError | undefined;
      // The developer channel (telemetry bus) gets the full error; the model gets a
      // scrubbed message plus what the tool finished before failing, so it repairs
      // only the remainder instead of repeating completed side effects.
      const aborted = signal?.aborted === true;
      if (stopReason !== undefined && !aborted) return stoppedResult();
      const done = err?.context?.progress ?? progress;
      trace(aborted ? "call_aborted" : timedOut ? "call_timed_out" : "call_failed", "error", {
        attempts,
        durationMs: elapsedMs(executionStartTime),
        error: describeError(err),
        progress: capJson(done),
      });
      let message: string;
      const redactError = toolDef.redactError;
      if (typeof redactError === "function") {
        try {
          message = String(redactError(err));
        } catch {
          message = sanitizeErrorMessage(err?.message || String(err));
        }
      } else if (err instanceof ToolError && err.expose === false) {
        message = "Tool execution failed";
      } else {
        message = sanitizeErrorMessage(err?.message || String(err));
      }
      message = truncateResultString(message, charLimit);
      const details = {
        ...(typeof redactError === "function"
          ? {}
          : {
              error: {
                name: err?.name,
                ...(err?.code !== undefined ? { code: err.code } : {}),
                ...(err?.status !== undefined || err?.statusCode !== undefined
                  ? { status: err.status ?? err.statusCode }
                  : {}),
              },
            }),
        attempts,
        ...(timedOut ? { timedOut: true } : {}),
        ...(aborted ? { aborted: true } : {}),
        ...(done !== undefined ? { progress: capJson(done) } : {}),
        hint:
          done !== undefined
            ? "The tool failed part-way. Work reported in progress was NOT undone: do not repeat it, retry or fix only what remains."
            : "The tool failed and may have partially executed. Check before retrying side-effecting work.",
      };
      return {
        id: call.id,
        name: resolved.name,
        result: `Error executing ${resolved.name}: ${message}\n${JSON.stringify(details)}`,
        isError: true,
        durationMs: elapsedMs(executionStartTime),
        timing: buildTiming(aborted ? "aborted" : timedOut ? "timed_out" : "failed"),
      };
    } finally {
      releaseSlot?.();
      releaseGlobal?.();
    }
  };

  // Runs one call to its result, with its log and the `afterTool` hook; in: runAndReport, out: the result record.
  const finishCall = async (
    call: ToolCallRecord,
    callSignal: AbortSignal | undefined,
    onItsOwn?: () => void
  ): Promise<ToolResultRecord> => {
    const callStartMono = monotonicNowMs();
    let log: ToolLogWriter | undefined;
    try {
      log = openToolLog?.(call, sessionId);
    } catch {
      log = undefined; // logging is best effort: the call runs without a log
    }
    let result: ToolResultRecord;
    try {
      result = await runSingle(call, log, callStartMono, callSignal, onItsOwn);
    } finally {
      log?.close();
    }
    if (log) result.logFile = log.file;
    if (hooks?.afterTool) {
      const afterStartMono = monotonicNowMs();
      result = await applyAfterTool(hooks.afterTool, call, result, hookCtx);
      const afterToolHookMs = elapsedSince(afterStartMono);
      const resolvedDef = resolveTool(tools, call.name).definition;
      const limit = resolvedDef ? resultCharLimit(resolvedDef) : DEFAULT_MAX_RESULT_CHARS;
      if (!isSubagentResult(result.result)) {
        if (typeof result.result === "string") {
          result.result = truncateResultString(result.result, limit);
        } else {
          const json = JSON.stringify(result.result);
          if (typeof json === "string" && json.length > limit) result.result = truncateResultString(json, limit);
        }
      }
      if (result.timing) {
        result.timing = {
          ...result.timing,
          afterToolHookMs,
          endedAt: nowMs(),
          durationMs: elapsedSince(callStartMono),
        };
      }
    }
    return result;
  };

  // Gives a `background: true` call to `background` once its checks passed, answering for it that it started; a call its checks refuse is answered at once; in: runAndReport, out: the record the run goes on with.
  const startInBackground = async (call: ToolCallRecord, launcher: BackgroundToolLauncher, name: string) => {
    const controller = new AbortController();
    const forward = () => controller.abort(signal?.reason); // the run's abort stops the call only until it is on its own
    if (signal?.aborted) forward();
    else signal?.addEventListener("abort", forward, { once: true });
    const startedAt = nowMs();
    const startMono = monotonicNowMs();
    let launched: () => void = noop;
    const onItsOwn = new Promise<undefined>((resolve) => (launched = () => resolve(undefined)));
    const done = finishCall(call, controller.signal, () => launched());
    const early = await Promise.race([done, onItsOwn]);
    signal?.removeEventListener("abort", forward);
    if (early) return early;
    const taskId = launcher(
      { id: call.id, name, arguments: call.arguments },
      { done, cancel: (reason) => controller.abort(new Error(reason)) }
    );
    const durationMs = elapsedSince(startMono);
    return {
      id: call.id,
      name,
      result: fillPrompt(prompts.backgroundStarted, { tool: name, id: taskId }),
      isError: false,
      durationMs,
      timing: {
        id: call.id,
        name,
        startedAt,
        endedAt: nowMs(),
        durationMs,
        attempts: [],
        status: "background_started" as const,
        backgroundTaskId: taskId,
      },
    };
  };

  // Runs one call and reports its result at once; a throwing observer must not fail the run.
  const runAndReport = async (call: ToolCallRecord): Promise<ToolResultRecord> => {
    const resolved = resolveTool(tools, call.name);
    let activeCall = call;
    let autoBackground = false;
    if (resolved?.definition?.background === "auto") {
      const args = call.arguments;
      if (args && typeof args === "object" && !Array.isArray(args) && Object.hasOwn(args, BACKGROUND_ARG)) {
        const record = args as Record<string, unknown>;
        autoBackground = record[BACKGROUND_ARG] === true;
        const { [BACKGROUND_ARG]: _ignored, ...rest } = record;
        activeCall = { ...call, arguments: rest };
      }
    }
    const useBackground =
      background &&
      (resolved?.definition?.background === true || (resolved?.definition?.background === "auto" && autoBackground));
    const result = useBackground
      ? await startInBackground(activeCall, background, resolved.name)
      : await finishCall(activeCall, signal);
    try {
      onResult?.(result);
    } catch {
      // why: observers (persistence) are best-effort.
    }
    return result;
  };
  if (parallel && toolCalls.length > 1) {
    return Promise.all(toolCalls.map((tc) => runAndReport(tc)));
  }

  const results: ToolResultRecord[] = [];
  for (const tc of toolCalls) {
    results.push(await runAndReport(tc));
  }
  return results;
}
