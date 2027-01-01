import type {
  Provider,
  ProviderRequestOptions,
  ProviderGenerateResult,
  ModelSpec,
  ProviderRawData,
} from "../types/model.ts";
import { adapterModelId } from "../utils/provider-name.ts";
import type { ToolDefinition, ToolCallRecord, ToolResultRecord, StandardToolDeclaration } from "../types/tool.ts";
import type { TokenUsage } from "../types/core.ts";
import type { AgentHooks, AgentRunLimits, AgentRunOptions } from "../types/agent.ts";
import type { ContentPart, Message } from "../types/message.ts";
import { raceAbort } from "../utils/abort.ts";
import {
  AgentResponse,
  normalizeFinishReason,
  type FinishReason,
  type SubAgentExecutionMetadata,
  type StreamEvent,
} from "../types/response.ts";
import { priceUsage, reportUsageAnomaly } from "../session/store.ts";
import { telemetryBus } from "../telemetry.ts";
export { telemetryBus };
import { AssistantMessageEventStream } from "../streaming/event-stream.ts";
import { AgentContext } from "./context.ts";
import { toStandardToolDeclarations } from "../tools/tool.ts";
import {
  executeToolCalls,
  type BackgroundToolLauncher,
  findToolDefinition,
  isRepeatableTool,
  isReplaySafe,
  makeRepeatBlockedResult,
  shouldBlockRepeat,
  toolCallFingerprint,
  traceToolEvent,
  type ExecuteToolsOptions,
} from "../tools/executor.ts";
import { getModelFromCatalog, ensureModelCatalogFresh, validateModelThinking } from "../models/catalog.ts";
import { enforceFileAccess } from "../utils/safe-io.ts";
import { isSubagentResult, normalizeSubagentMetadata, type SubagentBackgroundRef } from "../tools/subagent-result.ts";
import { BudgetExceededError, TimeoutError, ToolError, ValidationError, abortError } from "../types/errors.ts";
import { applyCaptureRaw, type CaptureRawMode } from "../utils/raw-capture.ts";
import { previewPrompt } from "../utils/session.ts";
import { DEFAULT_PROMPTS, fillPrompt, type Prompts } from "../prompts/prompts.ts";
import { noteProviderTurn, normalizeStructuredOutput, parseStructuredOutput } from "../providers.ts";
import { clearInteractionChains } from "../providers/google.ts";
import { withProviderSlot } from "./governor.ts";
import { applyBeforeRequest, applyOnYield, hookContext } from "./hooks.ts";
import {
  isContextTooLongError,
  runCompactionTurn,
  shouldCompactContext,
  type CompactionTarget,
} from "./compaction.ts";
import type { ResolvedCompaction } from "../config/compaction.ts";
import { resolveNetworkTimeouts } from "./options.ts";
import { isTimerDelay } from "../utils/timer.ts";
import type { RunTimingTrace, SubagentTimingRef, TurnTimingTrace, WorkTimingTrace } from "../types/timing.ts";
import {
  beginTurnTiming,
  createRunTiming,
  elapsedSince,
  finalizeRunTiming,
  finalizeTurnTiming,
  monotonicNowMs,
  recordTurnTiming,
  roundDurationMs,
  type RunTimingCollector,
  type TurnTimingDraft,
} from "../session/timing.ts";

/** One mid-session steer request buffered while a run is active. */
export interface SteerEntry {
  prompt: string | ContentPart[];
  options?: AgentRunOptions;
  /**
   * @internal Settles the promise handed to the `steer()` caller. If the run
   * ends before the prompt is injected, the entry becomes a queued follow-up
   * (`deferredToQueue`) and the caller's promise resolves with THAT run's
   * response instead of the finished one.
   */
  settle?: { resolve: (res: AgentResponse) => void; reject: (err: unknown) => void; deferredToQueue?: boolean };
  /** @internal The caller's own stream of a streamed steer: if the steer becomes a follow-up, that run streams into it. */
  stream?: AssistantMessageEventStream;
  /** @internal Called once the prompt is in the conversation: a streamed steer starts carrying the run's events there. */
  onInjected?: () => void;
  /** @internal Set for a sub-agent's result (not something a caller typed): `saved` says its task record can deliver it again after a restart, `missed` is called when the run ends without having taken it. */
  result?: { saved: boolean; missed: () => void };
}

export interface AgentLoopConfig {
  agentName?: string;
  runId?: string;
  provider: Provider;
  modelId: string;
  context: AgentContext;
  tools: Record<string, ToolDefinition>;
  options?: ProviderRequestOptions;
  runOptions?: AgentRunOptions;
  maxTurns?: number;
  /** Local-file policy: media paths must resolve inside `roots` (see `AgentConfig.fileAccess`). */
  fileAccess?: { roots?: string[] };
  /** The session folder's `media/`, which `roots` never refuses in the conversation: restored pictures are paths into it. */
  ownMediaDir?: string;
  /**
   * What to do with the conversation when a run fails (not aborts):
   * - `"auto"` (default): roll back to the pre-run checkpoint, UNLESS a tool
   *   already executed. Rolling back then would erase the only record of real
   *   side effects (emails sent, rows written) and a retry would repeat them.
   * - `"rollback"`: always restore the checkpoint.
   * - `"keep"`: never restore it.
   */
  onFailure?: "auto" | "rollback" | "keep";
  /** What the Agent knows about this run beyond this one loop entry, shared by its retries: only the last failure applies `onFailure`. */
  attempts?: RunAttempts;
  /** Run and network limits (see `AgentConfig.limits`); unset keys take their defaults. */
  limits?: AgentRunLimits;
  /** Wire-exchange capture policy for `AgentResponse.raw` (default `"redacted"`: no bodies). */
  captureRaw?: CaptureRawMode;
  /**
   * Budget hook. Called with no argument at the start of every turn (time /
   * count checks) and with a priced usage snapshot after each model turn and
   * each finished sub-agent (charge + check). Throws `BudgetExceededError`
   * to stop the run.
   */
  enforceBudget?: (usage?: TokenUsage) => void;
  /** Called after every turn for durable persistence checkpoints (never fails a turn). */
  onProgress?: () => void;
  /** Called once per model call this agent made itself (never for its workers), with the provider's usage and the catalog spec: the source of `usageReport()`. */
  onTurnUsage?: (usage: TokenUsage, spec: ModelSpec | undefined) => void;
  /** Called the moment each tool call finishes, before the rest of its batch (the crash-proof record of finished work). */
  onToolResult?: (result: ToolResultRecord) => void;
  /** Takes over `background: true` tool calls (unset: this Agent cannot receive a result later, so they run as usual). */
  background?: BackgroundToolLauncher;
  /** Called when a model turn asked for tools, before any runs: earlier turns' results are in the history, so a saved result of theirs must not answer one of these calls (some models reuse ids like `call_0`). */
  onToolBatch?: () => void;
  /** Opens the log file of one tool call (see `ToolLogs`); unset when the Agent does not persist to a folder. */
  openToolLog?: ExecuteToolsOptions["openToolLog"];
  /**
   * Continue a run that a crash cut off instead of starting from a new prompt: tool calls the last assistant turn made
   * without a stored result are finished first (a result in `stored` is reused, anything else runs now), then the loop goes on.
   */
  resume?: { stored: Map<string, ToolResultRecord> };
  /**
   * Shared steer inbox for mid-session redirection. Entries are drained
   * between turns (after the current provider/tool work finishes) and
   * injected into the *current* turn — same response, same turn budget.
   * Mutated in place by `agent.steer()` / `run(..., { enqueue: "steer" })`.
   */
  steerInbox?: SteerEntry[];
  /** Filled with the sub-agent results that join this run: a rollback puts them back, since they happened whether or not the run did. */
  kept?: Array<string | ContentPart[]>;
  /** Called after steer entries are injected (streaming loops also push `steer_injected` events). */
  onSteerInjected?: (injectedPrompts: string[]) => void;
  /** Called when `beforeRequest` replaced the saved history (`{ history }`), with the old list and the new one: the Agent moves its run marks. */
  onHistoryReplaced?: (old: Message[], next: Message[]) => void;
  /** A failed run's history was put back as it was before the run: what `onHistoryReplaced` moved goes back too. */
  onRolledBack?: () => void;
  /** Called once at the end of each turn with its finalized {@link TurnTimingTrace}. */
  onTurnTiming?: (turn: TurnTimingTrace) => void;
  /** Called when the run's timing is finalized (also for a failed or aborted run): returns the `work` the run belongs to (see {@link WorkTimingTrace}) so the response, the stream's `done` event and a failure's `partial` all carry it. Must be pure: a retried run calls it again. */
  workTiming?: (run: RunTimingTrace) => WorkTimingTrace | undefined;
  /** The SDK prompts for this run (`AgentConfig.prompts` resolved); the shipped ones when unset. */
  prompts?: Prompts;
  /** The agent's hooks (`AgentConfig.hooks`): `beforeTool`/`afterTool` reach the executor, `beforeRequest` and `onYield` are called here. */
  hooks?: AgentHooks;
  /** Optional automatic in-session compaction config + target (resolved by `Agent`). */
  compaction?: {
    resolved: ResolvedCompaction;
    target: CompactionTarget;
  };
  /**
   * Canonical structured-output request (raw `AgentConfig.output`).
   * Normalized per turn for the provider wire; validated once at the end
   * into `AgentResponse.parsed`. Agent-level only.
   */
  output?: unknown;
  /** Settled background worker metadata attached to an automatic wake-up run. */
  seedSubagents?: SubAgentExecutionMetadata[];
}

/**
 * Drains pending steer entries into the conversation as new user messages,
 * telling each entry it joined (`onInjected`, so a streamed steer starts
 * streaming the run). Returns display previews for events/telemetry. Never throws: invalid
 * entries are rejected through their own promise/stream so one bad steer
 * neither fails the active turn nor reports success.
 */
function drainSteerInbox(config: AgentLoopConfig): string[] {
  const { context, steerInbox: inbox, prompts = DEFAULT_PROMPTS } = config;
  if (!inbox || inbox.length === 0) return [];
  const injected: string[] = [];
  for (let entry = inbox.shift(); entry; entry = inbox.shift()) {
    try {
      let prompt = entry.prompt as string | ContentPart[];
      const opts = entry.options;
      if (Array.isArray(prompt) && prompt.length === 0) continue;
      if (opts?.additionalContext) {
        const prefix = `${fillPrompt(prompts.additionalContext, { context: opts.additionalContext })}\n\n`;
        if (typeof prompt === "string") prompt = prefix + prompt;
        else prompt = [{ type: "text", text: prefix } as ContentPart, ...prompt];
      }
      context.addUserMessage(prompt);
      if (entry.result) config.kept?.push(prompt);
      injected.push(previewPrompt(entry.prompt));
      entry.onInjected?.();
    } catch (err) {
      // Reject the steer caller instead of silently dropping it and resolving with the active run's reply.
      if (entry.settle) {
        entry.settle.deferredToQueue = true;
        entry.settle.reject(err);
      }
      if (entry.stream) {
        entry.stream.push({ type: "error", error: err instanceof Error ? err : new Error(String(err)) });
      }
      continue;
    }
  }
  return injected;
}

// Reports one finished turn to the caller's onTurn hook (ids only), never throwing; in: both loops, out: AgentRunOptions.onTurn.
function emitTurn(
  runOptions: AgentRunOptions | undefined,
  turn: {
    turns: number;
    text?: string;
    thinking?: string;
    toolCalls?: ToolCallRecord[];
    toolResults?: ToolResultRecord[];
    timing?: TurnTimingTrace;
  }
): void {
  try {
    runOptions?.onTurn?.({
      turns: turn.turns,
      text: turn.text,
      thinking: turn.thinking,
      toolCalls: turn.toolCalls?.map((c) => ({ id: c.id, name: c.name })),
      toolResults: turn.toolResults?.map((r) => ({ id: r.id, name: r.name, isError: r.isError })),
      ...(turn.timing ? { timing: turn.timing } : {}),
    });
  } catch {
    // why: a callback or listener of yours must never break the run.
  }
}

/**
 * Per-turn `toolChoice`. `"none"` and `"validated"` (which forces nothing) hold for the whole run; a forced choice
 * (`"required"` or a pinned function) applies to the FIRST model turn only, and not at all to a run that already
 * called a tool (a retry or a resume): forcing it again would repeat the action, and forcing every turn would keep
 * the model calling tools until `maxTurns`, so the run could never produce a final answer.
 */
function toolChoiceForTurn(
  choice: ProviderRequestOptions["toolChoice"],
  mayForce: boolean
): ProviderRequestOptions["toolChoice"] {
  if (choice === undefined || choice === "auto") return undefined;
  if (choice === "none" || choice === "validated") return choice;
  return mayForce ? choice : undefined;
}

/** Whether a failed run should restore its pre-run checkpoint (see `AgentLoopConfig.onFailure`). */
function shouldRollbackOnFailure(
  policy: "auto" | "rollback" | "keep" | undefined,
  isAbort: boolean,
  toolsExecuted: boolean
): boolean {
  if (isAbort) return false;
  if (policy === "keep") return false;
  if (policy === "rollback") return true;
  return !toolsExecuted;
}

/** What the attempts of one run share: its retries, and the part before a crash when it was resumed. */
export interface RunAttempts {
  /** The history from before the first attempt: what a final rollback restores. */
  checkpoint: ReturnType<AgentContext["checkpoint"]>;
  /** A tool ran earlier in this run, so `"auto"` keeps the history and a forced `toolChoice` is over. */
  toolsExecuted: boolean;
  /** True when the caller is going to retry after this error. */
  willRetry: (error: unknown) => boolean;
  /** What the attempts have used so far: the run's limits, turn numbers and time go on from it. The loop adds to it. */
  used: {
    /** Turns the model answered, which is what `maxTurns` counts: a request that failed is not one. */
    turns: number;
    toolCalls: number;
    totalTokens: number;
    /** True once `maxTurns` leaves no turn for another attempt. */
    outOfTurns: boolean;
    /** The one timing record of the run, which every attempt adds its turns to. */
    timing?: RunTimingCollector;
  };
}

// Applies `onFailure` to a failed run. A run that will be retried keeps its history (the tools it ran and the messages
// steered into it) and only drops a finished answer, so it is asked for again; in: both loops' catch, out: the context.
function settleFailedRun(
  config: AgentLoopConfig,
  error: unknown,
  checkpoint: RunAttempts["checkpoint"],
  sessionId: string | undefined,
  isAbort: boolean,
  toolsExecuted: boolean
): void {
  const { context, attempts } = config;
  if (attempts) attempts.toolsExecuted = toolsExecuted;
  if (!isAbort && attempts?.willRetry(error)) {
    const last = context.messages[context.messages.length - 1];
    const isAnswer =
      last?.role === "assistant" && !(Array.isArray(last.content) && last.content.some((p) => p.type === "tool_call"));
    if (isAnswer) {
      const unanswered = { messages: context.messages.slice(0, -1), signatures: context.thoughtSignatures };
      context.rollback(unanswered, sessionId);
    }
    return;
  }
  // A ValidationError before the model answered anything is the SDK refusing the input itself: it was never sent.
  const refused =
    error instanceof ValidationError &&
    !context.messages.slice(checkpoint.messages.length).some((m) => m.role === "assistant");
  if (shouldRollbackOnFailure(config.onFailure, isAbort, toolsExecuted)) {
    context.rollback(checkpoint, sessionId);
    try {
      config.onRolledBack?.();
    } catch {
      // why: restoring the run marks is bookkeeping; the run's own error takes precedence.
    }
    for (const prompt of config.kept ?? []) context.addUserMessage(prompt);
  }
  // Left in the history, a refused prompt would fail every later run the same way.
  if (refused && !isAbort && config.onFailure !== "keep" && context.messages.at(-1)?.role === "user") {
    context.rollback({ messages: context.messages.slice(0, -1), signatures: context.thoughtSignatures }, sessionId);
  }
}

// Calls the persistence checkpoint hook, never throwing, and records its elapsed ms on `turnDraft` when provided; in: both loops after each step, out: Agent.persistNow.
function emitProgress(config: { onProgress?: () => void }, turnDraft?: TurnTimingDraft): void {
  const startMono = turnDraft ? monotonicNowMs() : 0;
  try {
    config.onProgress?.();
  } catch {
    // why: a callback or listener of yours must never break the run.
  }
  if (turnDraft) {
    turnDraft.persistMs = roundDurationMs((turnDraft.persistMs ?? 0) + (monotonicNowMs() - startMono));
  }
}

// ---------------------------------------------------------------------------
// Structured outputs (canonical output wiring for the loop).
// ---------------------------------------------------------------------------

// Normalizes the structured-output option once per run (raw value + provider spec); in: AgentLoopConfig.output, out: the final-answer validation.
function resolveLoopOutput(config: AgentLoopConfig): {
  raw: unknown;
  spec: import("../types/model.ts").StructuredOutputSpec | undefined;
} {
  const raw = (config as { output?: unknown }).output;
  const fromOptions = (config.options as { output?: import("../types/model.ts").StructuredOutputSpec } | undefined)
    ?.output;
  if (raw !== undefined && raw !== null) {
    // Throws ValidationError for invalid shapes — caught by run/stream catch
    // with partial attached, same as other config validation.
    const spec = normalizeStructuredOutput(raw);
    return { raw, spec };
  }
  if (fromOptions) return { raw: fromOptions, spec: fromOptions };
  return { raw: undefined, spec: undefined };
}

// Validates the final text against the structured-output option, throwing ValidationError on mismatch; in: the last model text, out: AgentResponse.parsed.
function parseFinalStructuredOutput(
  text: string,
  raw: unknown,
  spec: import("../types/model.ts").StructuredOutputSpec | undefined
): unknown | undefined {
  if (raw === undefined && spec === undefined) return undefined;
  // Strict-fail when opted in: invalid JSON/schema throws ValidationError.
  // Tool turns skip this (called only for final no-tool text).
  return parseStructuredOutput(text, raw ?? spec);
}

/**
 * Normalizes `maxTurns` to a safe positive integer (default Infinity).
 * `0` means infinite (no limit), matching the `timeout: 0` convention.
 * Prevents silent zero-turn runs from negative values (clamped to 1).
 */
function normalizeMaxTurns(value?: number): number {
  if (value === undefined) return Infinity;
  if (value === 0 || value === Infinity) return Infinity;
  if (!Number.isFinite(value as number)) return Infinity;
  return Math.max(1, Math.floor(value as number));
}

/**
 * Warns when an agent run stops because `maxTurns` was exhausted while
 * the model still wanted to call tools. Without this, the loop simply
 * returns the last tool-turn text (often empty) with `finishReason:
 * "tool_calls"`, which looks like success while dropping pending work.
 */
function warnMaxTurnsHit(agentName: string | undefined, maxTurns: number, pendingTools: string[]): void {
  const who = agentName ? `"${agentName}"` : "Agent";
  const tools = pendingTools.length > 0 ? ` Pending tool calls dropped: ${pendingTools.join(", ")}.` : "";
  // No console.* in library code — route via the telemetry bus
  // (default no-op; CLIs attach a pretty logger via telemetryBus.onEvent).
  try {
    telemetryBus.emitWarning(
      "agent.max_turns_truncated",
      `[Agent Accelerator] "${who}" hit maxTurns (${maxTurns}) with unfinished tool calls.${tools} Increase maxTurns or split the task.`,
      { agentName, maxTurns, pendingTools }
    );
  } catch {
    // why: telemetry emission is observability-only and must never throw.
  }
}

// ---------------------------------------------------------------------------
// Tool-call/result pairing repair.
// ---------------------------------------------------------------------------

/**
 * Repairs tool call/result pairing before each provider request.
 *
 * Providers reject a `tool_result` without its `tool_call`, a `tool_call`
 * without its result, AND (Chat-Completions style APIs) results that are not
 * directly after the assistant message that issued the calls. A prior abort or
 * crash can leave any of these in history, so the repair:
 * - re-emits every result immediately after its assistant message, in call order;
 * - turns a tool message written as a plain string (an imported or hand-built
 *   history has no part id) into the result of the next unanswered call of its
 *   tool, in order (an unnamed one answers any tool);
 * - synthesizes an error result for calls that never got one (e.g. `interrupt()`
 *   fired before the tools ran), at that same position;
 * - drops results whose id the model never issued.
 * Open-weight models that reuse one id for several calls keep one result per call.
 */
export function ensureToolPairing(context: AgentContext, prompts: Prompts = DEFAULT_PROMPTS): void {
  try {
    type ToolResultPart = Extract<ContentPart, { type: "tool_result" }>;
    const messages = context.messages;
    // Pass 1: queue every existing result part by id, and every plain-string tool answer by tool name (document order).
    const results = new Map<string, Array<{ part: ToolResultPart; message: (typeof messages)[number] }>>();
    const plain = new Map<string, string[]>(); // tool name ("" = unnamed) -> its plain-string answers
    for (const m of messages) {
      if (m?.role === "tool" && typeof m.content === "string") {
        const key = typeof m.name === "string" ? m.name : "";
        plain.set(key, [...(plain.get(key) ?? []), m.content]);
        continue;
      }
      if (m?.role !== "tool" || !Array.isArray(m.content)) continue;
      for (const p of m.content) {
        if (p && p.type === "tool_result" && typeof p.id === "string" && p.id) {
          const q = results.get(p.id) ?? [];
          q.push({ part: p, message: m });
          results.set(p.id, q);
        }
      }
    }
    // Pass 2: rebuild, placing each assistant's results right behind it.
    const rebuilt: typeof messages = [];
    for (const m of messages) {
      if (m?.role === "tool") continue; // re-emitted next to their calls (orphans dropped)
      rebuilt.push(m);
      if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (const p of m.content) {
        if (!p || p.type !== "tool_call" || typeof p.id !== "string" || !p.id) continue;
        const hit = results.get(p.id)?.shift();
        const name = typeof p.name === "string" ? p.name : "tool";
        const answer = hit ? undefined : (plain.get(name)?.shift() ?? plain.get("")?.shift());
        if (hit) {
          // Reuse the original message object when it carried exactly this result.
          rebuilt.push(
            hit.message.content.length === 1 ? hit.message : { role: "tool", name: hit.part.name, content: [hit.part] }
          );
        } else if (answer !== undefined) {
          rebuilt.push({ role: "tool", name, content: [{ type: "tool_result", id: p.id, name, result: answer }] });
        } else {
          traceToolEvent("call_interrupted", "warn", { id: p.id, name }, {});
          rebuilt.push({
            role: "tool",
            name,
            content: [
              {
                type: "tool_result",
                id: p.id,
                name,
                result: fillPrompt(prompts.toolInterrupted, { tool: name, id: p.id }),
                isError: true,
              },
            ],
          });
        }
      }
    }
    const unchanged = rebuilt.length === messages.length && rebuilt.every((m, i) => m === messages[i]);
    if (!unchanged) context.messages = rebuilt;
  } catch {
    // why: this repair replaces the history only when it is complete, so if it fails the history stays as it was.
  }
}

// ---------------------------------------------------------------------------
// Abort + limits helpers.
// ---------------------------------------------------------------------------

interface LoopLimits {
  maxTurns?: number;
  deadlineMs?: number;
  maxToolCallsPerRun?: number;
  maxTotalTokens?: number;
  requestTimeoutMs: number;
  firstByteTimeoutMs: number;
  streamIdleTimeoutMs: number;
}

/** Resolves the run limits with defaults (timeouts tolerate reasoning). */
function resolveLoopLimits(
  config: AgentLoopConfig,
  fallbackMaxTurns: number
): LoopLimits & { maxTurns: number; deadlineMs: number; maxToolCallsPerRun: number; maxTotalTokens: number } {
  const raw: Record<string, unknown> = { ...(config.limits ?? {}) };
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  let maxTurns = fallbackMaxTurns;
  const limMax = num(raw.maxTurns);
  if (limMax !== undefined) {
    const normLim = normalizeMaxTurns(limMax);
    maxTurns = Math.min(maxTurns, normLim);
  }
  const deadlineMs = num(raw.deadlineMs) ?? Infinity;
  const maxToolCallsPerRun = num(raw.maxToolCallsPerRun) ?? Infinity;
  const maxTotalTokens = num(raw.maxTotalTokens) ?? Infinity;
  const { requestTimeoutMs, firstByteTimeoutMs, streamIdleTimeoutMs } = resolveNetworkTimeouts(raw);
  return {
    maxTurns,
    deadlineMs,
    maxToolCallsPerRun,
    maxTotalTokens,
    requestTimeoutMs,
    firstByteTimeoutMs,
    streamIdleTimeoutMs,
  };
}

// The session id a run's provider calls use (run override, else agent default); in: AgentLoopConfig, out: rollback and routing.
function loopSessionId(config: AgentLoopConfig): string | undefined {
  try {
    return (
      (config.runOptions as { sessionId?: string } | undefined)?.sessionId ||
      (config.options as { sessionId?: string } | undefined)?.sessionId
    );
  } catch {
    return undefined;
  }
}

// Builds an AbortError that carries the run's partial progress; in: an abort reason + partial usage, out: the error the run rejects with.
function makeAbortError(partial: { usage: TokenUsage; turns: number; text?: string }, reason?: unknown): Error {
  let base: Error;
  if (reason instanceof Error && reason.name === "AbortError") base = reason;
  else if (reason instanceof Error) base = new Error(reason.message || "Aborted");
  else if (typeof reason === "string" && reason) base = new Error(reason);
  else base = new Error("Aborted");
  // Reflect.set gives false, and never throws, for a frozen or read-only error: the failure is still reported.
  Reflect.set(base, "name", "AbortError");
  Reflect.set(base, "partial", partial);
  return base;
}

// Attaches the progress of a failed run to its error unless the error already carries some (a thrown string or number has nowhere to keep it); in: the failure paths of both loops, out: nothing.
function attachPartial(error: unknown, partial: unknown): void {
  if (error === null || typeof error !== "object") return;
  if (Reflect.get(error, "partial") == null) Reflect.set(error, "partial", partial);
}

// The error an aborted run fails with: the AbortError itself, or one made from what was thrown, carrying the run's whole progress (the check that threw knew only part of it, and a provider's abort error none); in: both loops' catch blocks, out: the error to throw or fail the stream with.
function abortWithProgress(error: unknown, partial: ReturnType<typeof partialProgress>): Error {
  const abort = error instanceof Error && error.name === "AbortError" ? error : makeAbortError(partial, error);
  Reflect.set(abort, "partial", partial);
  return abort;
}

// Throws the run's AbortError as soon as its signal is aborted; in: loop checkpoints, out: nothing or a thrown abort.
function throwIfAborted(
  signal: AbortSignal | undefined,
  partial: { usage: TokenUsage; turns: number; text?: string }
): void {
  if (signal?.aborted) {
    throw makeAbortError(partial, signal?.reason ?? new Error("Aborted"));
  }
}

// Throws BudgetExceededError when the run's tokens (those of earlier attempts too) pass limits.maxTotalTokens; in: both loops after usage changes, out: nothing or a thrown error.
function checkTokenLimit(usage: TokenUsage, maxTotalTokens: number, earlier = 0): void {
  if (Number.isFinite(maxTotalTokens) && usage.totalTokens + earlier > maxTotalTokens) {
    throw new BudgetExceededError(
      `Token limit exceeded: ${usage.totalTokens + earlier} > limits.maxTotalTokens ${maxTotalTokens}.`,
      { context: { partial: { usage, turns: 0 } } }
    );
  }
}

// The error of a run that outlived limits.deadlineMs; in: checkDeadline and armDeadline, out: the error.
function deadlineError(deadlineMs: number): BudgetExceededError {
  return new BudgetExceededError(`[Agent Accelerator] Run deadline exceeded after ${deadlineMs}ms.`);
}

// A timer for limits.deadlineMs, so a slow model call or tool is cancelled when the time is up, not only the next turn held back; in: both loops at the start, out: the signal that aborts then, its error and the timer's release, or undefined with no deadline.
function armDeadline(
  startTime: number,
  deadlineMs: number
): { signal: AbortSignal; error: BudgetExceededError; release: () => void } | undefined {
  if (!isTimerDelay(deadlineMs)) return undefined;
  const error = deadlineError(deadlineMs);
  const controller = new AbortController();
  // Not unref'd: a tool that never settles must not let the process exit before the run has failed.
  const timer = setTimeout(() => controller.abort(error), Math.max(0, startTime + deadlineMs - Date.now()));
  return { signal: controller.signal, error, release: () => clearTimeout(timer) };
}

// Throws when the run has been going longer than limits.deadlineMs; in: both loops each turn, out: nothing or a thrown error.
function checkDeadline(startTime: number, deadlineMs: number): void {
  if (Number.isFinite(deadlineMs) && deadlineMs !== Infinity && Date.now() - startTime > deadlineMs) {
    throw deadlineError(deadlineMs);
  }
}

// Runs one provider call under the request timeout: the call gets its own signal, which the timer (and the run's abort) aborts, so its request and retries stop with it, and a call that ignores it is left behind; in: runAgentLoop, out: the call's result or a TimeoutError.
async function generateWithTimeout<T>(
  task: (signal: AbortSignal | undefined) => Promise<T>,
  runSignal: AbortSignal | undefined,
  timeoutMs: number
): Promise<T> {
  if (!isTimerDelay(timeoutMs)) return task(runSignal); // off: 0, Infinity, or longer than a timer can wait
  const call = new AbortController();
  const signal = runSignal ? AbortSignal.any([runSignal, call.signal]) : call.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutP = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new TimeoutError(`[Agent Accelerator] Request timed out after ${timeoutMs}ms.`);
        reject(error); // first, so this error wins over whatever the cancelled call rejects with
        call.abort(error);
      }, timeoutMs);
      try {
        timer.unref?.();
      } catch {
        // why: cancelling or releasing something that is already closed is harmless.
      }
    });
    return await Promise.race([task(signal), timeoutP]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Prices one usage snapshot with the one cost model (`priceUsage`): provider-reported total first, else catalog pricing scaled by `serviceTier`; undefined when unknown. In: loop turns and `accumulateUsage`, out: `usage.cost`. */
export function computeCostFromPricing(usage: TokenUsage, spec?: ModelSpec, serviceTier?: string): TokenUsage["cost"] {
  try {
    if (usage.cost && typeof usage.cost.totalCost === "number" && usage.cost.totalCost >= 0) {
      return usage.cost;
    }
    if (!spec) return usage.cost;
    const priced = priceUsage(usage, spec, serviceTier ? { serviceTier } : undefined);
    return priced
      ? {
          inputCost: priced.inputCost,
          outputCost: priced.outputCost,
          cacheReadCost: priced.cacheReadCost,
          cacheWriteCost: priced.cacheWriteCost,
          totalCost: priced.totalCost,
        }
      : usage.cost;
  } catch {
    // why: cost is observability-only — pricing failures must never break turns.
    return usage.cost;
  }
}

// Adds the media token details of `source` into `target` (kept only when something was reported); in: accumulateUsage, out: target.inputDetails / outputDetails.
function sumDetails(target: TokenUsage, source: TokenUsage, key: "inputDetails" | "outputDetails"): void {
  const from = source[key] as Record<string, number | undefined> | undefined;
  if (!from) return;
  const into = ((target[key] as Record<string, number> | undefined) ??= {});
  for (const [k, v] of Object.entries(from)) if (typeof v === "number") into[k] = (into[k] ?? 0) + v;
}

// ---------------------------------------------------------------------------
// Canonical usage accumulation (pure w.r.t. source).
// Invariants (see assertUsageInvariants in session/store.ts):
// - token counts are finite integers >= 0;
// - cachedTokens/cacheReadTokens are a SUBSET of inputTokens (clamped below
//   so no consumer observes >100% hit rates);
// - thinkingTokens is a SUBSET of outputTokens when both are reported
//   (reasoning is generated output; enforced in the test helper, documented
//   here because providers vary on which side they omit).
// This function never mutates `source`: the priced cost is cloned
// into a local before folding into the target.
// ---------------------------------------------------------------------------
// Adds one turn's usage (and its priced cost) into a running total without touching the source; in: both loops per model turn and finished worker, out: the run's accumulatedUsage.
export function accumulateUsage(target: TokenUsage, source: TokenUsage, spec?: ModelSpec, serviceTier?: string): void {
  target.inputTokens += source.inputTokens || 0;
  target.outputTokens += source.outputTokens || 0;
  target.totalTokens += source.totalTokens || 0;
  target.cachedTokens = (target.cachedTokens ?? 0) + (source.cachedTokens ?? 0);
  target.cacheReadTokens = (target.cacheReadTokens ?? 0) + (source.cacheReadTokens ?? 0);
  target.cacheWriteTokens = (target.cacheWriteTokens ?? 0) + (source.cacheWriteTokens ?? 0);
  target.thinkingTokens = (target.thinkingTokens ?? 0) + (source.thinkingTokens ?? 0);
  sumDetails(target, source, "inputDetails");
  sumDetails(target, source, "outputDetails");

  // Canonical invariant (provider-agnostic): cache hits are a subset of
  // input. Some providers occasionally report cached > input on long chained
  // runs, which surfaces as >100% hit rates downstream. Clamp the aggregate
  // so no consumer can observe an impossible ratio.
  const preCached = target.cachedTokens ?? 0;
  const preRead = target.cacheReadTokens ?? 0;
  target.cachedTokens = Math.min(preCached, target.inputTokens);
  target.cacheReadTokens = Math.min(preRead, target.inputTokens);
  if ((target.cachedTokens ?? 0) < preCached || (target.cacheReadTokens ?? 0) < preRead) {
    // No console — report via the anomaly hook + telemetry bus.
    reportUsageAnomaly({
      type: "cache_clamp",
      inputTokens: target.inputTokens,
      cachedTokens: preCached,
      cacheReadTokens: preRead,
    });
  }

  const priced = computeCostFromPricing(source, spec, serviceTier);
  // Pure — read `source` only; never assign back to `source.cost`.
  // Clone the priced cost so later target folds cannot alias source state.
  const sourceCost = priced ? { ...priced } : undefined;

  if (sourceCost || target.cost) {
    target.cost = {
      inputCost: (target.cost?.inputCost ?? 0) + (sourceCost?.inputCost ?? 0),
      outputCost: (target.cost?.outputCost ?? 0) + (sourceCost?.outputCost ?? 0),
      cacheReadCost: (target.cost?.cacheReadCost ?? 0) + (sourceCost?.cacheReadCost ?? 0),
      cacheWriteCost: (target.cost?.cacheWriteCost ?? 0) + (sourceCost?.cacheWriteCost ?? 0),
      totalCost: (target.cost?.totalCost ?? 0) + (sourceCost?.totalCost ?? 0),
    };
  }
}

// Turns a tool result into what the model sees: a branded delegation envelope becomes its text and yields validated worker metadata, anything else passes through; in: executed results, out: history + usage roll-up.
function sanitizeToolResult(r: ToolResultRecord): {
  sanitized: ToolResultRecord;
  metas: SubAgentExecutionMetadata[];
  background?: SubagentBackgroundRef;
} {
  // Only SDK-branded delegation envelopes are trusted. A plain object that
  // merely carries a `_subagentMetadata` key (e.g. scraped JSON) is ordinary
  // tool output: it must not replace what the model sees or touch billing.
  if (isSubagentResult(r.result)) {
    const xml = r.result.xml || r.result.toString?.() || String(r.result);
    return {
      sanitized: { ...r, result: xml },
      metas: normalizeSubagentMetadata(r.result._subagentMetadata),
      background: r.result._background,
    };
  }
  return { sanitized: r, metas: [] };
}

// ---------------------------------------------------------------------------
// Turn helpers shared by runAgentLoop and streamAgentLoop (one copy of the logic that both loops need).
// ---------------------------------------------------------------------------

// A zeroed usage total for a new run; in: both loops, out: the run's accumulatedUsage.
function newTurnUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thinkingTokens: 0,
  };
}

// What a failed run had done so far (the `partial` attached to its error); in: both loops' catch blocks, out: err.partial.
function partialProgress(
  usage: TokenUsage,
  turns: number,
  toolCalls: ToolCallRecord[],
  toolResults: ToolResultRecord[],
  subagents: SubAgentExecutionMetadata[],
  text: string | undefined,
  timing?: RunTimingTrace
): {
  usage: TokenUsage;
  cost: TokenUsage["cost"];
  turns: number;
  toolCalls: ToolCallRecord[];
  toolResults: ToolResultRecord[];
  subagents: SubAgentExecutionMetadata[];
  text: string | undefined;
  timing?: RunTimingTrace;
} {
  return { usage, cost: usage.cost, turns, toolCalls, toolResults, subagents, text, ...(timing ? { timing } : {}) };
}

// The provider options of one turn: the run's options plus this turn's tools, signal, forced tool choice, structured output and request timeout; in: both loops before each model call, out: provider.generate/stream options.
function buildTurnOptions(
  config: AgentLoopConfig,
  standardTools: StandardToolDeclaration[],
  signal: AbortSignal | undefined,
  mayForce: boolean,
  outputSpec: import("../types/model.ts").StructuredOutputSpec | undefined,
  requestTimeoutMs: number
): ProviderRequestOptions {
  const { options, runOptions } = config;
  const providerOptions: ProviderRequestOptions = {
    ...options,
    sessionId: runOptions?.sessionId || options?.sessionId,
    cache: options?.cache,
    tools: standardTools.length > 0 ? standardTools : undefined,
    signal,
    toolChoice: toolChoiceForTurn(options?.toolChoice, mayForce),
    ...(outputSpec ? { output: outputSpec } : {}),
  };
  // Per-request timeout pass-through (providers honor timeoutMs).
  if (Number.isFinite(requestTimeoutMs) && requestTimeoutMs !== Infinity) {
    providerOptions.timeoutMs = requestTimeoutMs;
  }
  return providerOptions;
}

// Refuses local media outside `fileAccess.roots`; the session's own `media/` folder counts as inside; in: both loops before each model call, out: nothing or a SecurityPolicyError.
async function checkFileAccess(config: AgentLoopConfig): Promise<void> {
  const roots = config.fileAccess?.roots;
  if (!roots) return;
  await enforceFileAccess(config.context.messages, config.ownMediaDir ? [...roots, config.ownMediaDir] : roots);
}

// Moves an empty-text turn's reasoning into its answer, only when the caller opted in; in: a finished model turn, out: that turn's text and thinking.
function promoteThinkingIfAllowed(
  turn: { text: string; thinking?: string; toolCalls?: unknown[] },
  runOptions: AgentRunOptions | undefined
): void {
  if ((turn.text && turn.text.trim() !== "") || (turn.toolCalls && turn.toolCalls.length > 0) || !turn.thinking) return;
  // Thinking is exposed via events/traces and onTurn. Promoting it to answer text is gated (default OFF): without the
  // opt-in the run returns the provider's empty text and finishReason.
  if (!shouldPromoteThinkingToAnswer(runOptions)) return;
  const mutable = turn as { text: string; thinking?: string };
  if (turn.thinking.includes("</think>")) {
    const parts = turn.thinking.split(/<\/(?:think|thought)>/i);
    mutable.thinking = parts[0]!.replace(/<(?:think|thought)>/i, "").trim() || undefined;
    mutable.text = parts.slice(1).join("").trim();
  } else {
    mutable.text = turn.thinking;
    mutable.thinking = undefined;
  }
}

// Counts one finished model turn: adds it to the run's usage, reports it to the agent's own spending, then checks the budgets and the token limit; in: both loops after each provider call, out: accumulatedUsage and a thrown BudgetExceededError when a cap is passed.
function recordModelTurn(
  config: AgentLoopConfig,
  accumulated: TokenUsage,
  usage: TokenUsage,
  spec: ModelSpec | undefined,
  maxTotalTokens: number
): void {
  const serviceTier = config.options?.serviceTier;
  accumulateUsage(accumulated, usage, spec, serviceTier);
  config.context.lastInputTokens = usage.inputTokens; // how full the context is, for the next turn's hooks
  try {
    config.onTurnUsage?.(usage, spec);
  } catch {
    // why: a callback or listener of yours must never break the run.
  }
  config.enforceBudget?.({ ...usage, cost: computeCostFromPricing(usage, spec, serviceTier) });
  checkTokenLimit(accumulated, maxTotalTokens, config.attempts?.used.totalTokens);
}

// Counts a reply and adds it to the history. One the history does not get (empty, or a budget or token limit threw on it) must not stay the end of a server-side chain, or the next request repeats what that reply already answered; in: both loops after each model call, out: the history, else the session's chain dropped.
function keepReply(context: AgentContext, sessionId: string | undefined, keep: () => void): void {
  const before = context.messages.length;
  try {
    keep();
  } finally {
    if (context.messages.length === before && sessionId) clearInteractionChains(sessionId);
  }
}

// Finalizes a turn draft, records it in the run timing collector, and notifies `onTurnTiming`; in: both loops at turn end, out: TurnTimingTrace.
function commitTurnTiming(
  runTiming: RunTimingCollector,
  draft: TurnTimingDraft,
  config: { onTurnTiming?: (turn: TurnTimingTrace) => void }
): TurnTimingTrace {
  const trace = finalizeTurnTiming(draft);
  recordTurnTiming(runTiming, trace);
  try {
    config.onTurnTiming?.(trace);
  } catch {
    // why: timing observer is best-effort and must never fail the run.
  }
  return trace;
}

// Finalizes the run timing and adds the `work` the Agent says the run belongs to; in: both loops at every place a run ends (done, failed, aborted), out: RunTimingTrace.
function finishRunTiming(runTiming: RunTimingCollector, config: Pick<AgentLoopConfig, "workTiming">): RunTimingTrace {
  const timing = finalizeRunTiming(runTiming);
  try {
    const work = config.workTiming?.(timing);
    return work ? { ...timing, work } : timing;
  } catch {
    // why: the work figure is bookkeeping and must never fail a run or hide its own error.
    return timing;
  }
}

// Asks `beforeRequest` what to send this turn, enforcing `fileAccess.roots` on any returned `history` or `messages` before saving or sending; in: both loops before each model call, out: the system prompt, messages, and optional hook timing.
async function requestWire(
  config: AgentLoopConfig,
  signal: AbortSignal | undefined,
  turn: number
): Promise<{ systemPrompt?: string; messages: Message[]; beforeRequestHookMs?: number }> {
  const { context } = config;
  const hookStartMono = config.hooks?.beforeRequest ? monotonicNowMs() : undefined;
  const decision = await applyBeforeRequest(config.hooks, hookContext(config, signal, turn), context);
  const beforeRequestHookMs = hookStartMono !== undefined ? elapsedSince(hookStartMono) : undefined;
  const roots = config.fileAccess?.roots;
  const allowedRoots = roots ? (config.ownMediaDir ? [...roots, config.ownMediaDir] : roots) : undefined;
  if (decision.history) {
    // Validate the replacement history before mutating context or saving it to disk.
    if (allowedRoots) await enforceFileAccess(decision.history, allowedRoots);
    const old = context.messages;
    context.messages = [...decision.history];
    context.summary = undefined;
    context.lastInputTokens = undefined;
    ensureToolPairing(context, config.prompts);
    try {
      config.onHistoryReplaced?.(old, context.messages);
    } catch {
      // why: moving the run marks is bookkeeping; it must never fail the turn.
    }
    emitProgress(config);
  }
  const messages = decision.messages ?? context.messagesForRequest();
  // Also enforce fileAccess.roots on messages returned only for this request.
  if (allowedRoots && decision.messages) await enforceFileAccess(decision.messages, allowedRoots);
  return {
    systemPrompt: decision.systemPrompt,
    messages,
    ...(beforeRequestHookMs !== undefined ? { beforeRequestHookMs } : {}),
  };
}

// Runs automatic in-session compaction before a turn when context fill hits threshold (or forcefully on context-too-long fallback); in: both loops, out: true when compacted.
async function maybeCompactBeforeTurn(
  config: AgentLoopConfig,
  signal: AbortSignal | undefined,
  force = false
): Promise<boolean> {
  const comp = config.compaction;
  if (!comp) return false;
  if (!force && !shouldCompactContext(config.context, comp.resolved)) return false;
  const outcome = await runCompactionTurn({
    context: config.context,
    target: comp.target,
    promptText: config.prompts?.compaction,
    signal,
    stateKey: config.options?.stateKey ?? config.options?.sessionId,
    sessionId: config.options?.sessionId,
    agentName: config.agentName,
    onUsage: config.onTurnUsage,
    onPersist: () => emitProgress(config),
  });
  return outcome !== undefined;
}

// Emits the full reasoning text of a turn on the telemetry bus (observability only: never in wire bodies, history or files); in: both loops after each model turn, out: a `turn.thinking` event.
function emitThinkingTrace(
  turn: { thinking?: string; thoughtSignature?: string },
  turns: number,
  providerId: string,
  modelId: string,
  sessionId: string | undefined
): void {
  if (!turn.thinking) return;
  try {
    telemetryBus.emit({
      code: "turn.thinking",
      message: `[Agent Accelerator] turn ${turns} thinking (${providerId}/${modelId})`,
      data: {
        turns,
        model: modelId,
        provider: providerId,
        sessionId,
        thinking: turn.thinking,
        ...(turn.thoughtSignature ? { thoughtSignature: turn.thoughtSignature } : {}),
      },
    });
  } catch {
    // why: telemetry is observability only and must never break the call.
  }
}

// Turns executed tool results into what goes into history: unwraps delegation envelopes, rolls each worker's usage into the run's total (calling `onWorker` for each), and returns the sanitized results plus worker usages for post-append budget checks; in: both loops after a tool batch, out: the results for the context, `allSubagents`, and usages to check after recording tool results.
function rollUpToolResults(
  results: ToolResultRecord[],
  config: AgentLoopConfig,
  accumulated: TokenUsage,
  allSubagents: SubAgentExecutionMetadata[],
  onWorker?: (worker: SubAgentExecutionMetadata, toolCallId: string) => void,
  subagentTimings?: SubagentTimingRef[]
): { sanitizedResults: ToolResultRecord[]; workerUsages: TokenUsage[] } {
  const sanitizedResults: ToolResultRecord[] = [];
  const workerUsages: TokenUsage[] = [];
  for (const r of results) {
    const { sanitized, metas, background } = sanitizeToolResult(r);
    if (background?.status === "running") {
      subagentTimings?.push({
        workerId: background.workerId,
        taskId: background.taskId,
        name: background.workerName,
        startedAt: r.timing?.startedAt ?? Date.now(),
        launchDurationMs: r.timing?.durationMs ?? r.durationMs ?? 0,
        status: "running",
      });
    }
    if (metas.length > 0) {
      allSubagents.push(...metas);
      for (const s of metas) {
        if (s.raw) s.raw = applyCaptureRaw(s.raw, config.captureRaw);
        const subagentSpec = getModelFromCatalog(s.provider, s.model);
        if (subagentSpec && (!s.usage?.cost || !s.usage.cost.totalCost)) {
          s.usage.cost = computeCostFromPricing(s.usage, subagentSpec);
        }
        accumulateUsage(accumulated, s.usage, subagentSpec);
        workerUsages.push(s.usage);
        onWorker?.(s, r.id);
        if (background?.status !== "running") {
          const endedAt = Date.now();
          subagentTimings?.push({
            workerId: background?.workerId ?? s.trackingId ?? s.name,
            ...(background?.taskId ? { taskId: background.taskId } : {}),
            name: s.name,
            startedAt: Math.max(0, endedAt - s.durationMs),
            endedAt,
            launchDurationMs: background ? (r.timing?.durationMs ?? 0) : 0,
            durationMs: s.durationMs,
            ...(s.timing
              ? {
                  thinkingMs: s.timing.totalThinkingMs,
                  outputMs: s.timing.totalOutputMs,
                  toolsMs: s.timing.totalToolsMs,
                }
              : {}),
            status: s.isError ? "failed" : "completed",
          });
        }
      }
    }
    sanitizedResults.push(sanitized);
  }
  return { sanitizedResults, workerUsages };
}

/**
 * Stops a model from hammering the same call. Per fingerprint (name + stable
 * args) the guard counts CONSECUTIVE turns: the first two identical calls run,
 * the third in a row is answered with a synthetic `repeat_blocked` error so
 * the model reuses the earlier result or changes approach. Tools declared
 * `repeatable` (or `idempotent`, e.g. status polling) are never blocked.
 * A fingerprint that skips a turn starts over.
 */
async function executeToolCallsWithRepeatGuard(options: {
  tools: Record<string, ToolDefinition>;
  toolCalls: ToolCallRecord[];
  onResult?: (result: ToolResultRecord) => void;
  openToolLog?: ExecuteToolsOptions["openToolLog"];
  previousFingerprints: Set<string>;
  repeatCounts: Map<string, number>;
  prompts?: Prompts;
  hooks?: AgentHooks;
  fileRoots?: readonly string[];
  fetch?: typeof fetch;
  agentName?: string;
  signal?: AbortSignal;
  sessionId?: string;
  onSubagentEvent?: ExecuteToolsOptions["onSubagentEvent"];
  background?: BackgroundToolLauncher;
}): Promise<{ results: ToolResultRecord[]; fingerprints: Set<string> }> {
  const { toolCalls, previousFingerprints, repeatCounts } = options;
  const currentFingerprints = new Set<string>();
  const blocked = new Map<string, ToolResultRecord>();
  const executable: ToolCallRecord[] = [];

  for (const call of toolCalls) {
    const fingerprint = toolCallFingerprint(call);
    currentFingerprints.add(fingerprint);
    const def = findToolDefinition(options.tools, call.name);
    if (def && isRepeatableTool(def)) {
      executable.push(call);
      continue;
    }
    if (!previousFingerprints.has(fingerprint)) repeatCounts.delete(fingerprint); // streak broken
    if (shouldBlockRepeat(previousFingerprints, call, repeatCounts)) {
      traceToolEvent(
        "call_blocked",
        "warn",
        call,
        { agentName: options.agentName, sessionId: options.sessionId },
        { reason: "repeat_blocked" }
      );
      blocked.set(call.id, makeRepeatBlockedResult(call, options.prompts?.toolRepeatBlocked));
    } else {
      executable.push(call);
    }
  }
  // Streaks only survive while the fingerprint keeps appearing every turn.
  for (const fp of [...repeatCounts.keys()]) if (!currentFingerprints.has(fp)) repeatCounts.delete(fp);

  const executed =
    executable.length > 0
      ? await executeToolCalls({
          tools: options.tools,
          toolCalls: executable,
          agentName: options.agentName,
          parallel: true,
          signal: options.signal,
          sessionId: options.sessionId,
          onSubagentEvent: options.onSubagentEvent,
          onResult: options.onResult,
          openToolLog: options.openToolLog,
          prompts: options.prompts,
          hooks: options.hooks,
          fileRoots: options.fileRoots,
          fetch: options.fetch,
          background: options.background,
        })
      : [];
  const byId = new Map<string, ToolResultRecord[]>();
  for (const result of executed) {
    const queue = byId.get(result.id) ?? [];
    queue.push(result);
    byId.set(result.id, queue);
  }
  for (const [id, result] of blocked) {
    const queue = byId.get(id) ?? [];
    queue.push(result);
    byId.set(id, queue);
  }

  return {
    // Consume per-id queues in call order: some open-weights models reuse one
    // id for several distinct calls in a turn, and a plain id->result map
    // would hand every call the last result. Queues keep each result aligned
    // with its own call.
    results: toolCalls.map((call) => byId.get(call.id)?.shift()).filter((r): r is ToolResultRecord => Boolean(r)),
    fingerprints: currentFingerprints,
  };
}

/** Tool calls of the LAST assistant message that have no result in the conversation yet (a crash or interrupt cut them off); a plain-string tool message answers the next call of its tool, as in `ensureToolPairing`. */
export function unfinishedToolCalls(messages: AgentContext["messages"]): ToolCallRecord[] {
  let lastAssistant = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  const calls = lastAssistant < 0 ? [] : messages[lastAssistant]!.content;
  if (!Array.isArray(calls)) return [];
  const answered = new Set<string>();
  const plain = new Map<string, number>(); // tool name ("" = unnamed) -> plain-string answers, as ensureToolPairing pairs them
  for (const m of messages.slice(lastAssistant + 1)) {
    if (m.role === "tool" && typeof m.content === "string") {
      const key = typeof m.name === "string" ? m.name : "";
      plain.set(key, (plain.get(key) ?? 0) + 1);
    }
    if (m.role !== "tool" || !Array.isArray(m.content)) continue;
    for (const p of m.content) if (p.type === "tool_result") answered.add(p.id);
  }
  // Takes one plain-string answer for a call of tool `name` (its own first, then an unnamed one); false when none is left.
  const takePlain = (name: string): boolean => {
    for (const key of [name, ""]) {
      const left = plain.get(key) ?? 0;
      if (left > 0) {
        plain.set(key, left - 1);
        return true;
      }
    }
    return false;
  };
  const open: ToolCallRecord[] = [];
  for (const p of calls) {
    if (p.type === "tool_call" && !answered.has(p.id) && !takePlain(p.name)) {
      open.push({
        id: p.id,
        name: p.name,
        arguments: p.arguments,
        ...(p.rawArguments ? { rawArguments: p.rawArguments } : {}),
        ...(p.callId ? { callId: p.callId } : {}),
      });
    }
  }
  return open;
}

/** Answers every unfinished call of the last assistant turn: with its saved result when the call finished, otherwise with the "interrupted" error the pairing repair writes; in: Agent.markRunStart, before a new run replaces a cut-off one, out: tool messages at the end of the conversation (so the new run's mark points at its own prompt). */
export function closeUnfinishedToolCalls(
  context: AgentContext,
  stored: Map<string, ToolResultRecord>,
  prompts: Prompts = DEFAULT_PROMPTS
): void {
  const results = unfinishedToolCalls(context.messages).map((call): ToolResultRecord => {
    const saved = stored.get(call.id);
    if (saved) return saved;
    const name = call.name || "tool";
    traceToolEvent("call_interrupted", "warn", { id: call.id, name }, {});
    return {
      id: call.id,
      name,
      result: fillPrompt(prompts.toolInterrupted, { tool: name, id: call.id }),
      isError: true,
    };
  });
  context.addToolResults(results);
}

/** True when the conversation ends with tool results of a batch in which a tool called `ctx.stop` (the run was meant to end there). */
export function endsWithStop(messages: AgentContext["messages"]): boolean {
  for (let i = messages.length - 1; i >= 0 && messages[i]!.role === "tool"; i--) {
    const content = messages[i]!.content;
    if (Array.isArray(content) && content.some((p) => p.type === "tool_result" && p.stopped === true)) return true;
  }
  return false;
}

// Finishes the tool calls a crash left open (stored result reused, anything else executed now) and records the results in the conversation; in: a resumed run's config, out: tool results in context + what the response should report.
async function finishInterruptedTools(
  config: AgentLoopConfig
): Promise<{ calls: ToolCallRecord[]; results: ToolResultRecord[]; subagents: SubAgentExecutionMetadata[] }> {
  const open = unfinishedToolCalls(config.context.messages);
  const none = { calls: [], results: [], subagents: [] };
  if (open.length === 0 || !config.resume) return none;
  const stored = config.resume.stored;
  // A call with no saved result may already have done its work before the crash: only replay-safe tools run again, every other call is answered as interrupted (the model decides whether to repeat it).
  const unfinished = open.filter((c) => !stored.has(c.id));
  const toRun = unfinished.filter((c) => isReplaySafe(findToolDefinition(config.tools, c.name)));
  const skipped = new Map<string, ToolResultRecord>();
  for (const call of unfinished) {
    if (toRun.includes(call)) continue;
    traceToolEvent(
      "call_interrupted",
      "warn",
      call,
      { agentName: config.agentName, sessionId: config.runOptions?.sessionId || config.options?.sessionId },
      { reason: "resume_not_replay_safe" }
    );
    const result: ToolResultRecord = {
      id: call.id,
      name: call.name,
      result: fillPrompt((config.prompts ?? DEFAULT_PROMPTS).toolInterrupted, { tool: call.name, id: call.id }),
      isError: true,
      durationMs: 1,
    };
    skipped.set(call.id, result);
    try {
      config.onToolResult?.(result);
    } catch {
      // why: persistence of the note is best-effort
    }
  }
  const executed = toRun.length
    ? await executeToolCalls({
        tools: config.tools,
        toolCalls: toRun,
        agentName: config.agentName,
        parallel: true,
        signal: config.runOptions?.signal,
        sessionId: config.runOptions?.sessionId || config.options?.sessionId,
        onResult: config.onToolResult,
        openToolLog: config.openToolLog,
        prompts: config.prompts,
        hooks: config.hooks,
        fileRoots: config.fileAccess?.roots,
        fetch: config.options?.fetch,
        background: config.background,
      })
    : [];
  const ran = new Map([...skipped, ...executed.map((r): [string, ToolResultRecord] => [r.id, r])]);
  const subagents: SubAgentExecutionMetadata[] = [];
  const results = open.map((call) => {
    const result = ran.get(call.id) ?? stored.get(call.id);
    if (!result) throw new ToolError(`[Agent Accelerator] No result for tool call ${call.id} (${call.name}).`);
    const { sanitized, metas } = sanitizeToolResult(result);
    subagents.push(...metas);
    return sanitized;
  });
  config.context.addToolResults(results);
  emitProgress(config);
  return { calls: open, results, subagents };
}

/**
 * Runs a single non-streaming agent turn or multi-turn loop
 */
export async function runAgentLoop(config: AgentLoopConfig): Promise<AgentResponse> {
  await ensureModelCatalogFresh();
  const {
    agentName,
    provider,
    modelId,
    context,
    tools,
    options,
    runOptions,
    maxTurns: rawMaxTurns = Infinity,
  } = config;
  const wireModel = adapterModelId(provider.id, modelId);
  const fallbackMaxTurns = normalizeMaxTurns(rawMaxTurns);
  const limits = resolveLoopLimits(config, fallbackMaxTurns);
  const maxTurns = limits.maxTurns;
  // Structured outputs: normalize once (throws ValidationError for bad shapes).
  const loopOutput = resolveLoopOutput(config);
  // Pre-run checkpoint for onFailure rollback.
  const preRunCp = config.attempts?.checkpoint ?? context.checkpoint();
  const sessionIdForRollback = loopSessionId(config);

  // Partial-run state hoisted outside try so the catch block can attach
  // {usage,cost,turns,toolCalls,toolResults,text,timing} to ANY thrown error.
  // Earlier attempts of this run: the limits, turn numbers and time count over all of them.
  const used = config.attempts?.used;
  const turnsLeft = maxTurns - (used?.turns ?? 0);
  const loopStartMono = monotonicNowMs();
  const runTiming =
    used?.timing ??
    createRunTiming({
      runId: config.runId,
      sessionId: sessionIdForRollback,
      startedAt: Date.now(),
      startedMonoMs: loopStartMono,
    });
  if (used) used.timing = runTiming;
  const startTime = runTiming.startedAt;
  const earlierTurnRecords = runTiming.turns.length;
  let answeredTurns = 0;
  let activeTurnDraft: TurnTimingDraft | undefined;
  const accumulatedUsage: TokenUsage = newTurnUsage();
  const allToolCalls: ToolCallRecord[] = [];
  const allToolResults: ToolResultRecord[] = [];
  const allSubagents: SubAgentExecutionMetadata[] = [];
  let finalResult: ProviderGenerateResult | null = null;
  let turns = 0;
  let toolsExecuted = config.attempts?.toolsExecuted ?? false;
  let stoppedByTool = false;
  let previousToolCallFingerprints = new Set<string>();
  const repeatCounts = new Map<string, number>();
  const deadline = armDeadline(startTime, limits.deadlineMs);
  const userSignal = runOptions?.signal;
  // What stops this run's calls and tools: the caller's signal, or the deadline.
  const signal = deadline
    ? userSignal
      ? AbortSignal.any([userSignal, deadline.signal])
      : deadline.signal
    : userSignal;

  try {
    const standardTools = toStandardToolDeclarations(tools, { offerAutoBackground: Boolean(config.background) });

    if (config.resume) {
      const finished = await finishInterruptedTools(config);
      stoppedByTool = finished.results.some((r) => r.stopped) || endsWithStop(context.messages);
      if (finished.calls.length > 0) {
        toolsExecuted = true;
        allToolCalls.push(...finished.calls);
        allToolResults.push(...finished.results);
        for (const meta of finished.subagents) {
          allSubagents.push(meta);
          accumulateUsage(accumulatedUsage, meta.usage, getModelFromCatalog(meta.provider, meta.model));
        }
      }
    }
    runTiming.setupMs ??= elapsedSince(loopStartMono);

    while (!stoppedByTool && turns < turnsLeft) {
      // Fail fast on abort (throws AbortError with partial).
      throwIfAborted(signal, { usage: accumulatedUsage, turns, text: finalResult?.text });
      checkDeadline(startTime, limits.deadlineMs);
      config.enforceBudget?.();
      // Repair orphan tool pairs before every request.
      ensureToolPairing(context, config.prompts);
      await checkFileAccess(config);
      turns++;
      const turnDraft = beginTurnTiming(earlierTurnRecords + turns);
      activeTurnDraft = turnDraft;

      const spec = getModelFromCatalog(provider.id, modelId);

      const providerOptions = buildTurnOptions(
        config,
        standardTools,
        signal,
        turns === 1 && !toolsExecuted,
        loopOutput.spec,
        limits.requestTimeoutMs
      );

      // A long-running call (e.g. Google long decode) times each HTTP request itself: no whole-call race.
      const longRunning = provider.isLongRunning?.(wireModel, providerOptions) === true;
      // Automatic in-session KV-cache-preserving compaction (between turns, never inside a tool batch).
      await maybeCompactBeforeTurn(config, signal);
      // The slot wait comes first and is not timed: the request timeout starts once the slot is held.
      let wire = await requestWire(config, signal, turns);
      let genResult: Awaited<ReturnType<Provider["generate"]>>;
      let compactedRetryUsed = false;
      for (;;) {
        if (wire.beforeRequestHookMs !== undefined) turnDraft.beforeRequestHookMs = wire.beforeRequestHookMs;
        const slotRequestStart = monotonicNowMs();
        try {
          genResult = await withProviderSlot(provider.id, signal, async () => {
            const slotAcquiredAt = monotonicNowMs();
            turnDraft.concurrencyWaitMs = elapsedSince(slotRequestStart, slotAcquiredAt);
            const call = generateWithTimeout(
              (callSignal) =>
                provider.generate(
                  wireModel,
                  {
                    systemPrompt: wire.systemPrompt,
                    messages: wire.messages,
                  },
                  { ...providerOptions, signal: callSignal }
                ),
              signal,
              longRunning ? Infinity : limits.requestTimeoutMs
            );
            // A provider that ignores its signal is left behind at the deadline.
            const res = await raceAbort(call, deadline?.signal, () => abortError("Run deadline exceeded"));
            const reqDoneAt = monotonicNowMs();
            turnDraft.providerRequestMs = elapsedSince(slotAcquiredAt, reqDoneAt);
            turnDraft.firstByteMs = turnDraft.providerRequestMs;
            return res;
          });
          break;
        } catch (err) {
          if (!compactedRetryUsed && !signal?.aborted && isContextTooLongError(err)) {
            const compacted = await maybeCompactBeforeTurn(config, signal, true);
            if (compacted) {
              compactedRetryUsed = true;
              wire = await requestWire(config, signal, turns);
              continue;
            }
          }
          throw err;
        }
      }

      finalResult = genResult;
      answeredTurns++;

      // Canonical session routing: lets adapters detect provider switches.
      noteProviderTurn(providerOptions.stateKey ?? providerOptions.sessionId, provider.id);

      promoteThinkingIfAllowed(genResult, runOptions);

      // Count the reply and record the assistant turn in context
      keepReply(context, providerOptions.stateKey ?? providerOptions.sessionId, () => {
        recordModelTurn(config, accumulatedUsage, genResult.usage, spec, limits.maxTotalTokens);
        context.addAssistantMessage(
          genResult.text,
          genResult.toolCalls,
          genResult.thinking,
          genResult.thoughtSignature,
          genResult.providerSteps
        );
      });

      emitThinkingTrace(genResult, turns, provider.id, modelId, runOptions?.sessionId || options?.sessionId);

      // Mid-session steer: if new queries arrived during this provider turn,
      // inject them now. Tool turns still execute first (see below) so the
      // current action finishes before redirection.
      // A steer is taken only while a turn is left to answer it; on the last turn it waits and becomes a follow-up run.
      const noToolSteered =
        (!genResult.toolCalls || genResult.toolCalls.length === 0) && turns < turnsLeft ? drainSteerInbox(config) : [];

      // If no tool calls, generation is complete — unless steered, in which
      // case the injected message extends the SAME run (no new response).
      if (!genResult.toolCalls || genResult.toolCalls.length === 0) {
        emitTurn(runOptions, {
          turns,
          text: genResult.text,
          thinking: genResult.thinking,
          timing: finalizeTurnTiming(turnDraft),
        });
        if (noToolSteered.length > 0) {
          try {
            config.onSteerInjected?.(noToolSteered);
          } catch {
            // why: a callback or listener of yours must never break the run.
          }
        }
        emitProgress(config, turnDraft);
        if (noToolSteered.length > 0) {
          commitTurnTiming(runTiming, turnDraft, config);
          activeTurnDraft = undefined;
          continue;
        }
        // `onYield`: the hook may keep the run going with a new user message (same budget and turn limit). It is not
        // asked on the last allowed turn: no turn is left to answer its message.
        let more: string | ContentPart[] | undefined;
        if (turns < turnsLeft) {
          const yieldStartMono = config.hooks?.onYield ? monotonicNowMs() : undefined;
          more = await applyOnYield(config.hooks, hookContext(config, signal, turns), {
            text: genResult.text,
            thinking: genResult.thinking,
            turns,
          });
          if (yieldStartMono !== undefined) turnDraft.onYieldHookMs = elapsedSince(yieldStartMono);
        }
        if (more !== undefined) {
          context.addUserMessage(more);
          emitProgress(config, turnDraft);
          commitTurnTiming(runTiming, turnDraft, config);
          activeTurnDraft = undefined;
          continue;
        }
        commitTurnTiming(runTiming, turnDraft, config);
        activeTurnDraft = undefined;
        break;
      }

      // Execute tool calls — always parallel (model-driven)
      // Check abort before tools (throws AbortError with partial).
      throwIfAborted(signal, { usage: accumulatedUsage, turns, text: genResult.text });
      config.onToolBatch?.();
      emitProgress(config, turnDraft); // the calls are on record BEFORE they run, so a crash can finish them instead of forgetting them
      allToolCalls.push(...genResult.toolCalls);
      // Per-run tool-call budget.
      const runToolCalls = allToolCalls.length + (used?.toolCalls ?? 0);
      if (runToolCalls > limits.maxToolCallsPerRun) {
        throw new BudgetExceededError(
          `[Agent Accelerator] maxToolCallsPerRun exceeded (${runToolCalls} > ${limits.maxToolCallsPerRun}).`
        );
      }
      toolsExecuted = true;
      const toolBatchStart = monotonicNowMs();
      const guarded = await executeToolCallsWithRepeatGuard({
        tools,
        toolCalls: genResult.toolCalls,
        previousFingerprints: previousToolCallFingerprints,
        repeatCounts,
        agentName,
        signal,
        sessionId: runOptions?.sessionId || options?.sessionId,
        onResult: config.onToolResult,
        openToolLog: config.openToolLog,
        prompts: config.prompts,
        hooks: config.hooks,
        fileRoots: config.fileAccess?.roots,
        fetch: config.options?.fetch,
        background: config.background,
      });
      turnDraft.toolBatchMs = elapsedSince(toolBatchStart);
      const results = guarded.results;
      previousToolCallFingerprints = guarded.fingerprints;

      // Process results and extract any sub-agent execution metadata
      const { sanitizedResults, workerUsages } = rollUpToolResults(
        results,
        config,
        accumulatedUsage,
        allSubagents,
        undefined,
        turnDraft.subagents
      );
      for (const r of sanitizedResults) {
        if (r.timing) turnDraft.tools.push(r.timing);
      }

      // Record tool results in history and partial state BEFORE enforcing worker budgets.
      allToolResults.push(...sanitizedResults);
      context.addToolResults(sanitizedResults);
      for (const u of workerUsages) config.enforceBudget?.(u);
      checkTokenLimit(accumulatedUsage, limits.maxTotalTokens, used?.totalTokens);
      // Results are stored BEFORE the cancellation check so an abort
      // never drops executed tool work from history.
      throwIfAborted(signal, { usage: accumulatedUsage, turns, text: genResult.text });
      emitTurn(runOptions, {
        turns,
        text: genResult.text,
        thinking: genResult.thinking,
        toolCalls: genResult.toolCalls,
        toolResults: sanitizedResults,
        timing: finalizeTurnTiming(turnDraft),
      });
      // A tool ended the run (`ctx.stop`): the whole batch has finished, so stop here. Waiting steers become follow-ups.
      if (sanitizedResults.some((r) => r.stopped)) {
        stoppedByTool = true;
        emitProgress(config, turnDraft);
        commitTurnTiming(runTiming, turnDraft, config);
        activeTurnDraft = undefined;
        break;
      }
      // Steer drain AFTER tool results so call/result pairs stay adjacent.
      // The next loop iteration sends the injected user message to the model
      // within the same run (same usage/turn budget). On the last turn the steer waits and becomes a follow-up run.
      const toolSteered = turns < turnsLeft ? drainSteerInbox(config) : [];
      if (toolSteered.length > 0) {
        try {
          config.onSteerInjected?.(toolSteered);
        } catch {
          // why: a callback or listener of yours must never break the run.
        }
      }
      emitProgress(config, turnDraft);
      commitTurnTiming(runTiming, turnDraft, config);
      activeTurnDraft = undefined;

      // Abort always throws AbortError with partial attached (never
      // silently breaks).
      throwIfAborted(signal, { usage: accumulatedUsage, turns, text: finalResult?.text });
    }

    // maxTurns exhausted while the model still requested tools: the tool
    // results above were never sent back, so the run is truncated — surface
    // it via finishReason + warning instead of silently returning.
    const pendingCalls = finalResult?.toolCalls ?? [];
    const truncatedByMaxTurns = !stoppedByTool && turns >= turnsLeft && pendingCalls.length > 0;
    if (truncatedByMaxTurns) {
      warnMaxTurnsHit(
        agentName,
        maxTurns,
        pendingCalls.map((c) => c.name)
      );
    }

    // Structured outputs: validate final text only (tool turns skip this).
    // Strict-fail throws ValidationError with partial attached via catch below.
    let parsedOutput: unknown | undefined;
    if (loopOutput.raw !== undefined && !truncatedByMaxTurns && !stoppedByTool) {
      parsedOutput = parseFinalStructuredOutput(finalResult?.text || "", loopOutput.raw, loopOutput.spec);
    }

    return new AgentResponse({
      text: finalResult?.text || "",
      ...(parsedOutput !== undefined ? { parsed: parsedOutput } : {}),
      thinking: finalResult?.thinking,
      thoughtSignature: finalResult?.thoughtSignature,
      toolCalls: allToolCalls,
      toolResults: allToolResults,
      subagents: allSubagents,
      usage: accumulatedUsage,
      responseId: finalResult?.responseId,
      model: modelId,
      provider: provider.id,
      // Canonical finish reason + raw vendor passthrough.
      ...(stoppedByTool
        ? {
            finishReason: "stopped" as const,
            ...(finalResult?.finishReason ? { rawFinishReason: finalResult.finishReason } : {}),
          }
        : canonicalFinishReason(finalResult?.finishReason, truncatedByMaxTurns)),
      durationMs: Date.now() - startTime,
      timing: finishRunTiming(runTiming, config),
      raw: applyCaptureRaw(finalResult?.raw, config.captureRaw) as ProviderRawData,
      turns,
    });
  } catch (caught) {
    // The deadline's own abort is a limit the run hit, not the caller aborting it.
    const expired = deadline?.signal.aborted && !runOptions?.signal?.aborted ? deadline.error : undefined;
    const err: unknown = expired ?? caught;
    // Run-level onFailure rollback (default restores pre-run
    // checkpoint; opt out with onFailure: "keep").
    // Aborts are excluded so partial history survives interruption.
    const isAbort =
      !expired && ((err as { name?: string } | null)?.name === "AbortError" || !!runOptions?.signal?.aborted);
    if (used) {
      used.turns += answeredTurns;
      used.toolCalls += allToolCalls.length;
      used.totalTokens += accumulatedUsage.totalTokens;
      used.outOfTurns = used.turns >= maxTurns; // set before `willRetry` is asked
    }
    try {
      settleFailedRun(config, err, preRunCp, config.options?.stateKey ?? sessionIdForRollback, isAbort, toolsExecuted);
    } catch {
      // why: rollback is best-effort — the original error takes precedence.
    }
    if (activeTurnDraft) {
      recordTurnTiming(runTiming, finalizeTurnTiming(activeTurnDraft));
      activeTurnDraft = undefined;
    }
    // Every failure carries its partial progress for observability; an abort surfaces as AbortError with all of it.
    const partial = partialProgress(
      accumulatedUsage,
      turns,
      allToolCalls,
      allToolResults,
      allSubagents,
      finalResult?.text,
      finishRunTiming(runTiming, config)
    );
    if (isAbort) throw abortWithProgress(err, partial);
    attachPartial(err, partial);
    throw err;
  } finally {
    deadline?.release();
  }
}

/**
 * Runs a streaming agent loop, pushing deltas to an AssistantMessageEventStream
 */
export function streamAgentLoop(config: AgentLoopConfig): AssistantMessageEventStream {
  const outerStream = new AssistantMessageEventStream();
  const startTime = Date.now();

  // Cancellation: merge user signal + outer cancel() into one linked controller.
  // Native fetch honors abortSignal on every provider, so aborting this
  // stops the HTTP request; we also cancel the active inner provider stream.
  const linked = new AbortController();
  const userSignal = config.runOptions?.signal;
  const forwardUserAbort = () => {
    try {
      linked.abort(userSignal?.reason);
    } catch {
      try {
        linked.abort();
      } catch {
        // why: cancelling or releasing something that is already closed is harmless.
      }
    }
  };
  if (userSignal?.aborted) forwardUserAbort();
  else userSignal?.addEventListener("abort", forwardUserAbort, { once: true });
  let currentInner = null as AssistantMessageEventStream | null; // assigned inside the provider-slot closure, so no narrowing to null
  outerStream.awaitProducer(); // a cancel aborts `linked`; the stream fails once this loop has stopped
  const removeOuterCancel = outerStream.onCancel(() => {
    try {
      linked.abort(outerStream.cancelError);
    } catch {
      // why: cancelling or releasing something that is already closed is harmless.
    }
    try {
      currentInner?.cancel();
    } catch {
      // why: cancelling or releasing something that is already closed is harmless.
    }
  });
  linked.signal.addEventListener("abort", () => {
    try {
      currentInner?.cancel();
    } catch {
      // why: cancelling or releasing something that is already closed is harmless.
    }
  });
  const throwIfCancelled = (partial?: { usage: TokenUsage; turns: number; text?: string }) => {
    if (linked.signal.aborted || outerStream.isCancelled()) {
      const fallback: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      throw makeAbortError(
        partial ?? { usage: fallback, turns: 0 },
        linked.signal?.reason ?? new Error("Stream aborted")
      );
    }
  };

  // Per-run checkpoint + limits for the streaming loop.
  const streamPreCp = config.attempts?.checkpoint ?? config.context.checkpoint();
  const streamSessionId = loopSessionId(config);
  const streamFallbackMax = normalizeMaxTurns((config as { maxTurns?: number }).maxTurns);
  const streamLimits = resolveLoopLimits(config, streamFallbackMax);
  const streamStartTime = startTime;
  const streamDeadline = armDeadline(streamStartTime, streamLimits.deadlineMs);
  streamDeadline?.signal.addEventListener("abort", () => linked.abort(streamDeadline.error), { once: true });

  (async () => {
    // Hoisted for catch-block partial reporting.
    const streamStartMono = monotonicNowMs();
    const runTiming = createRunTiming({
      runId: config.runId,
      sessionId: streamSessionId,
      startedAt: startTime,
      startedMonoMs: streamStartMono,
    });
    let activeTurnDraft: TurnTimingDraft | undefined;
    let accumulatedUsage: TokenUsage = newTurnUsage();
    let lastResponse: AgentResponse | null = null;
    let turns = 0;
    // Tool progress hoisted so failures carry toolCalls/toolResults.
    const allToolCalls: ToolCallRecord[] = [];
    const allToolResults: ToolResultRecord[] = [];
    const allSubagents: SubAgentExecutionMetadata[] = config.seedSubagents ? [...config.seedSubagents] : [];
    let toolsExecuted = config.attempts?.toolsExecuted ?? false;
    try {
      await raceAbort(ensureModelCatalogFresh(), linked.signal, () => abortError("Stream aborted"));
      // Re-validate after refresh: Agent.stream() validates before the catalog
      // is guaranteed fresh, so a cold cache validates permissively. A mismatch
      // discovered here fails the stream instead of reaching the provider.
      {
        const lvl = config.options?.thinking?.level; // the run's own level, else the agent's (buildProviderOptions)
        if (lvl) {
          try {
            validateModelThinking(config.provider.id, config.modelId, lvl);
          } catch (err) {
            outerStream.fail(err instanceof Error ? err : new Error(String(err)));
            return;
          }
        }
      }
      const { agentName, provider, modelId, context, tools, options, runOptions } = config;
      const wireModel = adapterModelId(provider.id, modelId);
      const maxTurns = streamLimits.maxTurns;

      const standardTools = toStandardToolDeclarations(tools, { offerAutoBackground: Boolean(config.background) });
      // Structured outputs: normalize once for the whole stream run.
      let streamOutputRaw: unknown;
      let streamOutputSpec: import("../types/model.ts").StructuredOutputSpec | undefined;
      try {
        const resolved = resolveLoopOutput(config);
        streamOutputRaw = resolved.raw;
        streamOutputSpec = resolved.spec;
      } catch (err) {
        outerStream.fail(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      accumulatedUsage = newTurnUsage();

      // allToolCalls/allToolResults/allSubagents are hoisted above (fresh
      // per stream run); just reset turn counters here.
      lastResponse = null;
      turns = 0;
      let previousToolCallFingerprints = new Set<string>();
      const repeatCounts = new Map<string, number>();
      let stoppedByTool = false;
      runTiming.setupMs = elapsedSince(streamStartMono);

      while (turns < maxTurns) {
        throwIfCancelled({ usage: accumulatedUsage, turns, text: lastResponse?.text });
        checkDeadline(streamStartTime, streamLimits.deadlineMs);
        config.enforceBudget?.();
        ensureToolPairing(context, config.prompts);
        await checkFileAccess(config);
        turns++;
        const turnDraft = beginTurnTiming(turns);
        activeTurnDraft = turnDraft;

        const spec2 = getModelFromCatalog(provider.id, modelId);

        const providerOptions = buildTurnOptions(
          config,
          standardTools,
          linked.signal,
          turns === 1 && !toolsExecuted,
          streamOutputSpec,
          streamLimits.requestTimeoutMs
        );

        const longRunning = provider.isLongRunning?.(wireModel, providerOptions) === true;
        // Automatic in-session KV-cache-preserving compaction (between turns, never inside a tool batch).
        await maybeCompactBeforeTurn(config, linked.signal);
        // The provider slot is held from the request until the stream ends, fails or is cancelled; first-byte and idle timers start after it is held.
        const wire = await requestWire(config, linked.signal, turns);
        if (wire.beforeRequestHookMs !== undefined) turnDraft.beforeRequestHookMs = wire.beforeRequestHookMs;
        const slotRequestStart = monotonicNowMs();
        const turnResponse = await withProviderSlot(provider.id, linked.signal, async () => {
          const slotAcquiredAt = monotonicNowMs();
          turnDraft.concurrencyWaitMs = elapsedSince(slotRequestStart, slotAcquiredAt);
          let firstEventAt: number | undefined;
          let firstThinkingAt: number | undefined;
          let firstOutputAt: number | undefined;
          const innerStream = provider.stream(
            wireModel,
            {
              systemPrompt: wire.systemPrompt,
              messages: wire.messages,
            },
            providerOptions
          );
          currentInner = innerStream as AssistantMessageEventStream;
          // A stop that landed while the stream was being made: the abort listener ran before there was one to cancel.
          if (linked.signal.aborted) currentInner.cancel();

          // First-byte + idle timeouts around SSE (tolerate reasoning).
          // Implemented as races on the inner iterator so a hung provider
          // surfaces as TimeoutError instead of hanging the run forever.
          {
            const it = (innerStream as AsyncIterable<StreamEvent>)[Symbol.asyncIterator]();
            let first = true;
            let doneIter = false;
            while (!doneIter) {
              // Long-running streams pause for minutes between chunks; the adapter guards stalls and reconnects.
              const waitMs = longRunning
                ? Infinity
                : first
                  ? streamLimits.firstByteTimeoutMs
                  : streamLimits.streamIdleTimeoutMs;
              let timer: ReturnType<typeof setTimeout> | undefined;
              const timeoutP = isTimerDelay(waitMs)
                ? new Promise<never>((_, reject) => {
                    timer = setTimeout(() => {
                      reject(
                        new TimeoutError(
                          `[Agent Accelerator] Stream ${first ? "first-byte" : "idle"} timed out after ${waitMs}ms.`
                        )
                      );
                    }, waitMs);
                    try {
                      timer.unref?.();
                    } catch {
                      // why: cancelling or releasing something that is already closed is harmless.
                    }
                  })
                : null;
              try {
                const nextP = it.next();
                const res = timeoutP ? await Promise.race([nextP, timeoutP]) : await nextP;
                if (timer) clearTimeout(timer);
                if (res.done) {
                  doneIter = true;
                  break;
                }
                first = false;
                throwIfCancelled({ usage: accumulatedUsage, turns, text: lastResponse?.text });
                const event = res.value as StreamEvent;
                const evNow = monotonicNowMs();
                if (firstEventAt === undefined || (turnDraft.firstByteMs === undefined && event.type !== "start")) {
                  firstEventAt ??= evNow;
                  if (event.type !== "start") {
                    turnDraft.firstByteMs = elapsedSince(slotAcquiredAt, evNow);
                  }
                }
                if (event.type === "thinking_delta") {
                  if (firstThinkingAt === undefined) firstThinkingAt = evNow;
                } else if (event.type === "text_delta" || event.type === "tool_call_complete") {
                  if (firstOutputAt === undefined) firstOutputAt = evNow;
                }
                // `error` waits for the catch below: the caller must not hear of the failure before the history is settled.
                const type = (event as StreamEvent)?.type;
                if (type !== "done" && type !== "error") {
                  // The provider's `start` event carries the request audit record: apply the capture policy.
                  outerStream.push(
                    event.type === "start" && event.raw
                      ? { ...event, raw: applyCaptureRaw(event.raw, config.captureRaw) }
                      : event
                  );
                }
              } catch (e) {
                if (timer) clearTimeout(timer);
                // Timeout: cancel the hung inner stream before surfacing.
                if ((e as Error)?.name === "TimeoutError") {
                  try {
                    currentInner?.cancel();
                  } catch {
                    // why: cancelling or releasing something that is already closed is harmless.
                  }
                }
                throw e;
              }
            }
          }

          const result = await innerStream.result();
          const streamEndAt = monotonicNowMs();
          if (turnDraft.firstByteMs === undefined && firstEventAt !== undefined) {
            turnDraft.firstByteMs = elapsedSince(slotAcquiredAt, firstEventAt);
          }
          turnDraft.providerRequestMs = elapsedSince(slotAcquiredAt, streamEndAt);
          if (firstThinkingAt !== undefined) {
            const thinkingEnd =
              firstOutputAt !== undefined && firstOutputAt >= firstThinkingAt ? firstOutputAt : streamEndAt;
            turnDraft.thinkingMs = elapsedSince(firstThinkingAt, thinkingEnd);
          }
          if (firstOutputAt !== undefined) {
            turnDraft.outputMs = elapsedSince(firstOutputAt, streamEndAt);
          }
          currentInner = null;
          return result;
        });
        throwIfCancelled({ usage: accumulatedUsage, turns, text: (turnResponse as { text?: string })?.text });
        lastResponse = turnResponse;
        // Canonical session routing: lets adapters detect provider switches.
        noteProviderTurn(providerOptions.stateKey ?? providerOptions.sessionId, provider.id);

        promoteThinkingIfAllowed(turnResponse, runOptions);

        keepReply(context, providerOptions.stateKey ?? providerOptions.sessionId, () => {
          recordModelTurn(config, accumulatedUsage, turnResponse.usage, spec2, streamLimits.maxTotalTokens);
          context.addAssistantMessage(
            turnResponse.text,
            turnResponse.toolCalls,
            turnResponse.thinking,
            turnResponse.thoughtSignature,
            turnResponse.providerSteps
          );
        });

        emitThinkingTrace(turnResponse, turns, provider.id, modelId, runOptions?.sessionId || options?.sessionId);

        // A steer is taken only while a turn is left to answer it; on the last turn it waits and becomes a follow-up run.
        const noToolSteered =
          (!turnResponse.toolCalls || turnResponse.toolCalls.length === 0) && turns < maxTurns
            ? drainSteerInbox(config)
            : [];
        if (!turnResponse.toolCalls || turnResponse.toolCalls.length === 0) {
          emitTurn(runOptions, {
            turns,
            text: turnResponse.text,
            thinking: turnResponse.thinking,
            timing: finalizeTurnTiming(turnDraft),
          });
          if (noToolSteered.length > 0) {
            for (const preview of noToolSteered) {
              try {
                outerStream.push({ type: "steer_injected", injectedPrompt: preview });
              } catch {
                // why: stream push never throws, but guard anyway to protect the loop.
              }
            }
            try {
              config.onSteerInjected?.(noToolSteered);
            } catch {
              // why: user callback — a throw must not fail the run.
            }
          }
          emitProgress(config, turnDraft);
          if (noToolSteered.length > 0) {
            commitTurnTiming(runTiming, turnDraft, config);
            activeTurnDraft = undefined;
            continue;
          }
          // `onYield`: the hook may keep the run going with a new user message (same budget and turn limit). It is not
          // asked on the last allowed turn: no turn is left to answer its message.
          let more: string | ContentPart[] | undefined;
          if (turns < maxTurns) {
            const yieldStartMono = config.hooks?.onYield ? monotonicNowMs() : undefined;
            more = await applyOnYield(config.hooks, hookContext(config, linked.signal, turns), {
              text: turnResponse.text,
              thinking: turnResponse.thinking,
              turns,
            });
            if (yieldStartMono !== undefined) turnDraft.onYieldHookMs = elapsedSince(yieldStartMono);
          }
          if (more !== undefined) {
            context.addUserMessage(more);
            emitProgress(config, turnDraft);
            commitTurnTiming(runTiming, turnDraft, config);
            activeTurnDraft = undefined;
            continue;
          }
          commitTurnTiming(runTiming, turnDraft, config);
          activeTurnDraft = undefined;
          break;
        }

        throwIfCancelled({ usage: accumulatedUsage, turns, text: turnResponse.text });
        config.onToolBatch?.();
        emitProgress(config, turnDraft); // the calls are on record BEFORE they run, so a crash can finish them instead of forgetting them
        allToolCalls.push(...turnResponse.toolCalls);
        if (allToolCalls.length > streamLimits.maxToolCallsPerRun) {
          throw new BudgetExceededError(
            `[Agent Accelerator] maxToolCallsPerRun exceeded (${allToolCalls.length} > ${streamLimits.maxToolCallsPerRun}).`
          );
        }
        // Typed tool lifecycle for streaming consumers.
        try {
          outerStream.push({ type: "tool_start", toolCalls: turnResponse.toolCalls });
        } catch {
          // why: stream push never throws, but guard anyway to protect the loop.
        }
        toolsExecuted = true;
        const toolBatchStart = monotonicNowMs();
        const guarded = await executeToolCallsWithRepeatGuard({
          tools,
          toolCalls: turnResponse.toolCalls,
          previousFingerprints: previousToolCallFingerprints,
          repeatCounts,
          agentName,
          signal: linked.signal,
          sessionId: runOptions?.sessionId || options?.sessionId,
          onResult: config.onToolResult,
          openToolLog: config.openToolLog,
          prompts: config.prompts,
          hooks: config.hooks,
          fileRoots: config.fileAccess?.roots,
          fetch: config.options?.fetch,
          background: config.background,
          onSubagentEvent: (ev) => {
            try {
              outerStream.push({
                type: "subagent_delta",
                subagentTrackingId: ev.trackingId,
                toolCallId: ev.toolCallId,
                delta: ev.delta,
                thinkingDelta: ev.thinkingDelta,
                partialText: ev.partialText,
                partialThinking: ev.partialThinking,
              });
            } catch {
              // why: stream push never throws; keep subagent progress flowing.
            }
          },
        });
        turnDraft.toolBatchMs = elapsedSince(toolBatchStart);
        const results = guarded.results;
        previousToolCallFingerprints = guarded.fingerprints;

        const { sanitizedResults, workerUsages } = rollUpToolResults(
          results,
          config,
          accumulatedUsage,
          allSubagents,
          (s, toolCallId) => outerStream.push({ type: "subagent_complete", subagent: s, toolCallId }),
          turnDraft.subagents
        );
        for (const r of sanitizedResults) {
          if (r.timing) turnDraft.tools.push(r.timing);
        }

        for (const res of sanitizedResults) {
          outerStream.push({
            type: "tool_result",
            toolResult: res,
          });
        }
        // Close the tool lifecycle opened by `tool_start` above.
        try {
          outerStream.push({ type: "tool_end", toolResults: sanitizedResults });
        } catch {
          // why: stream push never throws, but guard anyway to protect the loop.
        }

        // Store tool results BEFORE enforcing worker budgets or cancellation.
        allToolResults.push(...sanitizedResults);
        context.addToolResults(sanitizedResults);
        for (const u of workerUsages) config.enforceBudget?.(u);
        checkTokenLimit(accumulatedUsage, streamLimits.maxTotalTokens); // workers' tokens count too, before another paid turn
        throwIfCancelled({ usage: accumulatedUsage, turns, text: turnResponse.text });
        emitTurn(runOptions, {
          turns,
          text: turnResponse.text,
          thinking: turnResponse.thinking,
          toolCalls: turnResponse.toolCalls,
          toolResults: sanitizedResults,
          timing: finalizeTurnTiming(turnDraft),
        });
        // A tool ended the run (`ctx.stop`): the whole batch has finished, so stop here. Waiting steers become follow-ups.
        if (sanitizedResults.some((r) => r.stopped)) {
          stoppedByTool = true;
          emitProgress(config, turnDraft);
          commitTurnTiming(runTiming, turnDraft, config);
          activeTurnDraft = undefined;
          break;
        }
        // On the last turn the steer waits and becomes a follow-up run: no turn is left to answer it.
        const toolSteered = turns < maxTurns ? drainSteerInbox(config) : [];
        if (toolSteered.length > 0) {
          for (const preview of toolSteered) {
            try {
              outerStream.push({ type: "steer_injected", injectedPrompt: preview });
            } catch {
              // why: stream push never throws, but guard anyway to protect the loop.
            }
          }
          try {
            config.onSteerInjected?.(toolSteered);
          } catch {
            // why: user callback — a throw must not fail the run.
          }
        }
        emitProgress(config, turnDraft);
        commitTurnTiming(runTiming, turnDraft, config);
        activeTurnDraft = undefined;
        // An abort during this turn's callbacks fails the run, also on the last turn (the loop head would not see it).
        throwIfCancelled({ usage: accumulatedUsage, turns, text: turnResponse.text });
      }

      const lastToolCalls = lastResponse?.toolCalls ?? [];
      const truncatedByMaxTurns = !stoppedByTool && turns >= maxTurns && lastToolCalls.length > 0;
      if (truncatedByMaxTurns) {
        warnMaxTurnsHit(
          agentName,
          maxTurns,
          lastToolCalls.map((c) => c.name)
        );
      }
      const truncatedFinish = stoppedByTool
        ? {
            finishReason: "stopped" as const,
            ...(lastResponse?.finishReason ? { rawFinishReason: lastResponse.finishReason } : {}),
          }
        : canonicalFinishReason(lastResponse?.finishReason, truncatedByMaxTurns);

      // An answer that does not parse fails the run through the catch below, as in runAgentLoop (`onFailure`, partial).
      let streamParsed: unknown | undefined;
      if (streamOutputRaw !== undefined && !truncatedByMaxTurns && !stoppedByTool) {
        streamParsed = parseFinalStructuredOutput(lastResponse?.text || "", streamOutputRaw, streamOutputSpec);
      }

      const finalAgentResponse = new AgentResponse({
        text: lastResponse?.text || "",
        ...(streamParsed !== undefined ? { parsed: streamParsed } : {}),
        thinking: lastResponse?.thinking,
        thoughtSignature: lastResponse?.thoughtSignature,
        toolCalls: allToolCalls,
        toolResults: allToolResults,
        subagents: allSubagents,
        usage: accumulatedUsage,
        responseId: lastResponse?.responseId,
        model: modelId,
        provider: provider.id,
        // Canonical finish reason + raw vendor passthrough.
        ...truncatedFinish,
        durationMs: Date.now() - startTime,
        timing: finishRunTiming(runTiming, config),
        raw: applyCaptureRaw(lastResponse?.raw, config.captureRaw) as ProviderRawData,
        turns,
      });

      outerStream.push({
        type: "done",
        delta: "",
        usage: accumulatedUsage,
        finishReason: truncatedFinish.finishReason ?? lastResponse?.finishReason,
        rawFinishReason: truncatedFinish.rawFinishReason,
        responseId: lastResponse?.responseId,
      });

      outerStream.end(finalAgentResponse);
    } catch (caught) {
      // The deadline's own abort is a limit the run hit, not the caller aborting it (as in runAgentLoop).
      const expired =
        streamDeadline && linked.signal.reason === streamDeadline.error ? streamDeadline.error : undefined;
      const err: unknown = expired ?? caught;
      const raw = err instanceof Error ? err : new Error(String(err));
      const isAbort = !expired && (linked.signal.aborted || outerStream.isCancelled() || raw.name === "AbortError");
      // Streaming onFailure rollback (same policy as runAgentLoop;
      // aborts excluded so partial history survives).
      try {
        settleFailedRun(config, err, streamPreCp, config.options?.stateKey ?? streamSessionId, isAbort, toolsExecuted);
      } catch {
        // why: rollback is best-effort — the original error takes precedence.
      }
      if (activeTurnDraft) {
        recordTurnTiming(runTiming, finalizeTurnTiming(activeTurnDraft));
        activeTurnDraft = undefined;
      }
      // Every failure carries its partial progress for observability.
      const partial = partialProgress(
        accumulatedUsage,
        turns,
        allToolCalls,
        allToolResults,
        allSubagents,
        lastResponse?.text,
        finishRunTiming(runTiming, config)
      );
      // Aborts always surface as AbortError, with all of the run's progress. The abort's own reason wins over the
      // cancelled provider stream's generic "Stream aborted", as in run().
      if (isAbort) {
        const reason: unknown = linked.signal.aborted ? linked.signal.reason : undefined;
        outerStream.fail(abortWithProgress(reason instanceof Error ? reason : raw, partial));
      } else {
        attachPartial(raw, partial);
        outerStream.fail(raw);
      }
    } finally {
      // Whatever path led here, a cancelled stream is never left unsettled (a settled one ignores this).
      if (outerStream.isCancelled()) outerStream.fail(outerStream.cancelError ?? abortError("Stream aborted"));
      streamDeadline?.release();
      try {
        currentInner?.cancel();
      } catch {
        // why: inner streams tolerate double-cancel; cleanup must not throw.
      }
      try {
        userSignal?.removeEventListener("abort", forwardUserAbort);
      } catch {
        // why: listener removal is best-effort cleanup.
      }
      try {
        removeOuterCancel();
      } catch {
        // why: unsubscribe is best-effort cleanup.
      }
    }
  })();

  return outerStream;
}

// ---------------------------------------------------------------------------
// Thinking-promotion policy + canonical finish helper.
// (Appended here to avoid conflicts with other loop sections.)
// ---------------------------------------------------------------------------

/**
 * Whether an empty-text turn may promote `thinking` to answer `text`.
 * Default false: the run returns the provider's empty text with its
 * finishReason instead of fabricating an answer from reasoning. Opt in with
 * the run option `thinkingAsAnswerFallback: true`.
 */
function shouldPromoteThinkingToAnswer(runOptions?: AgentRunOptions): boolean {
  return runOptions?.thinkingAsAnswerFallback === true;
}

/**
 * Canonicalizes a provider finish reason for AgentResponse.
 * When `truncated` (maxTurns exhausted with pending tools), forces
 * `"max_turns"` and preserves the provider's reason in `rawFinishReason`.
 * Otherwise delegates to `normalizeFinishReason` (unknown vendor strings map
 * to `"error"` with the original in `rawFinishReason`).
 */
function canonicalFinishReason(
  providerReason: unknown,
  truncated: boolean
): { finishReason?: FinishReason; rawFinishReason?: string } {
  if (truncated) {
    if (typeof providerReason === "string" && providerReason && providerReason !== "max_turns") {
      return { finishReason: "max_turns", rawFinishReason: providerReason };
    }
    return { finishReason: "max_turns" };
  }
  if (typeof providerReason !== "string" || providerReason === "") return {};
  return normalizeFinishReason(providerReason);
}
