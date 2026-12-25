import type { z } from "zod";
import type { ToolCallTimingTrace } from "./timing.ts";

/** Live-event emitter handed to tools that stream progress (additive). */
export type ToolEmitFn = (event: { type: string; [k: string]: unknown }) => void;

export interface ToolExecutionContext {
  /** Unique ID for the model-generated invocation. */
  toolCallId: string;
  /** Name of the owning agent, when invoked through an Agent. */
  agentName?: string;
  /** Abort signal for parent cancellation or a tool timeout. */
  signal?: AbortSignal;
  /** Session identifier associated with this invocation. */
  sessionId?: string;
  /** Forwards live sub-agent deltas (used by the `subagents` tool for realtime tracking). */
  onSubagentEvent?: (event: {
    trackingId: string;
    delta?: string;
    thinkingDelta?: string;
    partialText?: string;
    partialThinking?: string;
  }) => void;
  /** Live-event emitter for tools that stream progress. */
  emit?: ToolEmitFn;
  /**
   * Writes one line to this call's log file (`tool-logs/<n>-<tool>.ndjson` in the session folder), flushed at once, so
   * after a crash it shows how far the call got: `ctx.log("uploaded 3 of 5 files", { done: 3 })`. Only written when the
   * Agent persists to a folder (`persist: { dir }`); otherwise a no-op. For developers, never sent to the model.
   */
  log: (message: string, data?: unknown) => void;
  /**
   * Ends the whole run from inside a tool, for example when your own permission check says no:
   * `if (!(await askUser("Pay $50?"))) ctx.stop("user declined the payment")`. It throws, so the code after it never runs
   * (even if you forget `return`). The reason is saved as this call's result; the other tool calls of the same batch
   * still run to completion; then the run ends with `finishReason: "stopped"` and NO further model turn, and the agent
   * waits for the next user message. `timeoutMs` counts the time spent waiting for your check.
   */
  stop: (reason: string) => never;
}

// biome-ignore lint/suspicious/noExplicitAny: `any` lets a record of tools with different input types be one `tools` value (`unknown` breaks it)
export type ToolExecuteFn<TInput = any, TOutput = any> = (
  input: TInput,
  context: ToolExecutionContext
) => Promise<TOutput> | TOutput;

// biome-ignore lint/suspicious/noExplicitAny: `any` lets a record of tools with different input types be one `tools` value (`unknown` breaks it)
export interface ToolDefinition<TInput = any, TOutput = any> {
  /** Optional public name; record keys are used when omitted. */
  name?: string;
  /** Description shown to the model when selecting tools. */
  description: string;
  /** Zod schema (or JSON Schema object) used to validate the model input. */
  input?: z.ZodType<TInput> | Record<string, unknown>;
  /** Explicit JSON Schema, taking precedence over `input` for provider declarations. */
  parameters?: Record<string, unknown>;
  /** Whether providers should enforce strict function-argument validation. */
  strict?: boolean;
  /** Maximum best-effort wall-clock time for one execution attempt in milliseconds. 0/undefined means no bound. Cancellation is cooperative via `signal`. */
  timeoutMs?: number;
  /** Maximum simultaneous calls for this tool. 0/undefined uses the global pool. */
  maxConcurrency?: number | string;
  /** Function executed after validation; its result is made JSON-safe for model context. */
  execute: ToolExecuteFn<TInput, TOutput>;
  /** Set by `imageTool` only: marks a picture tool and its model, so the Agent running it counts what each call spends. Internal. */
  imageSpend?: { model: string };
  // Policies the executor enforces (all optional).
  /** Maximum total attempts for transient failures. 0/undefined: 3 for an idempotent tool, else 1. */
  maxAttempts?: number | string;
  /**
   * Whether this tool is safe to retry on transient failures. Retry defaults
   * to a single attempt unless this is `true` (bounded retries) or `maxAttempts`
   * explicitly overrides the attempt count.
   */
  idempotent?: boolean;
  /**
   * Whether an identical call may repeat across consecutive turns. Defaults to
   * `true` for idempotent tools, `false` otherwise. Honored by repeat guards.
   */
  repeatable?: boolean;
  /**
   * After a crash, whether this tool may be run AGAIN when its call was cut off before a result was saved. `"safe"` means
   * running it twice does no harm (or the tool guards against it itself); `idempotent: true` counts as safe too. Any other
   * tool is NOT run again: the model gets an "interrupted, may have partly run" result and decides what to do.
   */
  replay?: "safe";
  /**
   * Run the call in the background: `true` always detaches (once arguments and `beforeTool` pass, the model is told it
   * started and the run goes on; the result arrives later via `onWake`). `"auto"` adds an optional boolean
   * `run_in_background` field to the schema so the model chooses per call (omitted or `false` runs normally); the field
   * is removed before validation, `beforeTool` and `execute`. Its `ctx.signal` belongs to the call, not the run. An
   * Agent that cannot receive results later (a scheduled run) does not offer the field and runs the tool as usual.
   */
  background?: boolean | "auto";
  /**
   * Maximum characters of a string tool result kept for model context.
   * Longer strings are truncated with a `[Truncated: ...]` marker.
   * `0`/omitted uses the executor default (20000).
   */
  maxResultChars?: number | string;
  /** Optional hook to redact/replace the error message sent back to the model. */
  redactError?: (err: unknown) => string;
  /** Opaque brand marker narrowing bare object literals to `tool()` output. */
  readonly __brand?: "ToolDefinition";
}

/** One `background: true` tool call that is running (`agent.backgroundTools.list()`). */
export interface BackgroundToolCall {
  taskId: string;
  toolName: string;
  /** The model's tool call id. */
  callId: string;
  /** The session whose run made the call: its result goes there. */
  sessionId: string;
  startedAt: number;
  arguments: unknown;
}

export interface StandardToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
  thoughtSignature?: string;
  /**
   * Provider pairing identifier, distinct from the item `id` when the
   * provider uses both (e.g. Responses `call_id` alongside the `fc_…` item
   * id). Tool results pair against this when present.
   */
  callId?: string;
}

export interface ToolResultRecord {
  id: string;
  name: string;
  result: unknown;
  isError?: boolean;
  durationMs?: number;
  /** Detailed timing trace of hooks, semaphore wait, and attempts for this call. */
  timing?: ToolCallTimingTrace;
  /** This call's log file, relative to the session folder (only when the Agent persists to a folder). */
  logFile?: string;
  /** The tool ended the run with `ctx.stop(reason)`; `result` is the reason. */
  stopped?: boolean;
  /** Media returned with `toolContent`, as inline data URLs (`result` is its text). Set only by the executor. */
  parts?: import("./message.ts").ContentPart[];
}

/**
 * Key of the marker object that replaces tool arguments whose streamed JSON
 * never parsed (`{ __truncated_raw: "<partial text>" }`). It is deliberately
 * not a plausible parameter name, so a real tool with a `raw` parameter is
 * never mistaken for a truncated call. Such calls are never executed.
 */
export const TRUNCATED_ARGS_KEY = "__truncated_raw";

/** True when `args` is exactly the truncated-arguments marker. */
export function isTruncatedArguments(args: unknown): boolean {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const keys = Object.keys(args as Record<string, unknown>);
  return (
    keys.length === 1 &&
    keys[0] === TRUNCATED_ARGS_KEY &&
    typeof (args as Record<string, unknown>)[TRUNCATED_ARGS_KEY] === "string"
  );
}
