import type { ModelSpec } from "./model.ts";
import type { ToolDefinition, ToolResultRecord } from "./tool.ts";
import type { ContentPart, Message } from "./message.ts";
import type { ThinkingLevel, CacheOption, ServiceTier } from "./core.ts";
import type { ModelProviderInstance } from "../providers/registry.ts";
import type { Agent } from "../agent/agent.ts";
import type { z } from "zod";
import type { PromptOverrides } from "../prompts/prompts.ts";
import type { TurnTimingTrace } from "./timing.ts";
import type { AssistantMessageEventStream } from "../streaming/event-stream.ts";

// ---------------------------------------------------------------------------
// Option types. Every option has exactly one name:
// - Worker model: `dynamicSubagents.model` (else the saved or default worker model).
// - Reasoning: `thinking` (Agent, run, `dynamicSubagents`, `ModelProvider.*`).
// - Busy policy: `midSession.whenBusy`.
// - Session identity: agent-level `sessionId` (per-run `sessionId` selects a named session entry).
// - Model identity: `ModelRef` = string (`provider/model`) | catalog `ModelSpec` | `ModelProviderInstance`.
// ---------------------------------------------------------------------------

/** Model reference: `provider/model` string, catalog spec, or provider helper result. */
export type ModelRef = string | ModelSpec | ModelProviderInstance;

/** Reasoning option: a bare level, or level + explicit token budget. */
export type ThinkingOption = ThinkingLevel | { level?: ThinkingLevel; budgetTokens?: number };

/** Retry policy. Read by the loop from `AgentConfig.retry`. */
export interface RetryPolicyConfig {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  budgetMs?: number;
}

/** Tool-selection control. String form is the portable subset. */
export type ToolChoiceOption =
  | "auto"
  | "none"
  | "required"
  | "validated"
  | { mode?: "auto" | "none" | "required" | "validated"; tool?: string };

/** Structured-output input. Zod, JSON Schema, or explicit form. */
export type StructuredOutputOption =
  | z.ZodType
  | Record<string, unknown>
  | {
      name?: string;
      description?: string;
      schema: z.ZodType | Record<string, unknown>;
      strict?: boolean;
    };

/** What a hook is told about the run it runs in. */
export interface HookContext {
  agentName?: string;
  sessionId?: string;
  /** Aborts when the run is interrupted; a hook that waits (an approval prompt) should honour it. */
  signal?: AbortSignal;
  /** 1-based model turn of the run (set by `beforeRequest` and `onYield`). */
  turn?: number;
  /**
   * Input tokens of the last model request in this conversation, as the provider counted them (set by `beforeRequest`
   * and `onYield`; unset before this process made one): with `contextWindow`, how full the context is.
   */
  inputTokens?: number;
  /** The model's context window in tokens, from the model catalog (set by `beforeRequest` and `onYield`; unset for a model the catalog does not know). */
  contextWindow?: number;
}

/** What `beforeTool` answers: nothing to let the call run, `{ block }` to refuse it (the reason is the call's error result), or `{ arguments }` to run it with other arguments (still validated against the tool's schema). */
type BeforeToolDecision = void | undefined | { block: string } | { arguments: Record<string, unknown> };

/**
 * What `afterTool` answers: nothing to keep the result, or the new `result`, `parts` and/or `isError`. A new `result`
 * drops the pictures and files the tool returned (`toolContent`); `parts` gives the media to send instead (`[]` = none).
 */
type AfterToolDecision = void | undefined | { result?: unknown; parts?: ContentPart[]; isError?: boolean };

/**
 * What `beforeRequest` answers: nothing to send as is, the `messages` and/or `systemPrompt` to send instead (this turn
 * only, the saved history is not changed), or a `history` that replaces the saved conversation from now on (for
 * example a summary plus the latest messages); it is saved, and sent unless `messages` is given too.
 */
type BeforeRequestDecision = void | undefined | { messages?: Message[]; systemPrompt?: string; history?: Message[] };

/** What `onYield` answers: nothing to end the run, or `{ continue }`, a user message that keeps the run going (same budget and turn limit). */
type OnYieldDecision = void | undefined | { continue: string | ContentPart[] };

/**
 * Hooks of one Agent (`AgentConfig.hooks`). Each may be async. `beforeTool` fails closed: a hook that throws blocks the call.
 * `afterTool` failing keeps the original result (and warns on the bus); `beforeRequest` or `onYield` throwing fails the run.
 */
export interface AgentHooks {
  beforeTool?: (
    call: { id: string; name: string; arguments: Record<string, unknown> },
    ctx: HookContext
  ) => BeforeToolDecision | Promise<BeforeToolDecision>;
  afterTool?: (
    call: { id: string; name: string; arguments: Record<string, unknown> },
    result: ToolResultRecord,
    ctx: HookContext
  ) => AfterToolDecision | Promise<AfterToolDecision>;
  beforeRequest?: (messages: Message[], ctx: HookContext) => BeforeRequestDecision | Promise<BeforeRequestDecision>;
  onYield?: (
    turn: { text: string; thinking?: string; turns: number },
    ctx: HookContext
  ) => OnYieldDecision | Promise<OnYieldDecision>;
}

/** Configuration used to construct an {@link Agent}. */
export interface AgentConfig {
  /** Display name used in tool and sub-agent metadata. */
  name?: string;
  /** Human-readable description used when this agent is delegated to. */
  description?: string;
  /** Stable system instructions for the agent. */
  instructions?: string;
  /** Model string (`provider/model`), catalog spec, or ModelProvider helper result. */
  model?: string | ModelSpec | ModelProviderInstance;
  /** Dynamic sub-agent spawning policy. `subagents` lists pre-defined workers; this enables LLM-spawned persisted multi-turn workers. */
  dynamicSubagents?: DynamicSubagentsConfig;
  /** Per-agent API key override. */
  apiKey?: string;
  /** Per-agent provider base URL override. */
  baseUrl?: string;
  /** Tools exposed to the model, keyed by name or supplied as an array. */
  tools?: Record<string, ToolDefinition> | ToolDefinition[];
  /** Reasoning level (a bare level or `{ level, budgetTokens }`), validated against the model catalog. */
  thinking?: ThinkingOption;
  /**
   * Prompt-cache lifetime: `"implicit" | "5m" | "30m" | "1h" | "12h"`. Omit for the provider default.
   * A value the provider does not support falls back to its default with one `provider_warning`.
   */
  cache?: CacheOption;
  /** Provider service tier, when supported. */
  serviceTier?: ServiceTier;
  /** Stable conversation/cache session ID. */
  sessionId?: string;
  /** Headers merged into every provider request. */
  headers?: Record<string, string>;
  /** Maximum model/tool turns per run. Omitted, `0` or `Infinity` means no limit. */
  maxTurns?: number;
  /** Fixed sub-agents exposed as delegation tools: an `Agent`, `{ name, description, agent }`, or a `SubAgentSpec` written as data (the SDK builds the `Agent`). */
  subagents?: (Agent | { name: string; description: string; agent: Agent } | SubAgentSpec)[];
  /** Clears conversation state before and after every run. */
  stateless?: boolean;
  /**
   * Mid-session queue policy for new queries arriving while a run is active.
   * - `{ mode: "steer" }`: only steer (inject into current turn) is allowed.
   * - `{ mode: "queue" }`: only queue (next-turn follow-up) is allowed.
   * - `{ mode: "auto" }` (default): caller picks per message via `enqueue` or `steer()`/`queue()`.
   * `interrupt` (stop the active run now, optionally start a new message) is always available, whatever the mode:
   * `interrupt()`, `interrupt(message)`, `enqueue: "interrupt"`, `cancel()` and `AbortSignal`.
   */
  midSession?: MidSessionConfig;
  /**
   * Durable session persistence: when set, steps append to `journal.ndjson`
   * (with periodic `session.json` snapshots) so a crash loses at most the
   * in-flight step. Pass `{ dir }` for `sessions/<sessionId>/` layout or
   * `{ file }` for a single pretty `.session.json` file. `persist: {}`
   * (neither) uses `<home>/sessions`. Writes are atomic and never fail a turn.
   */
  persist?: {
    dir?: string;
    file?: string;
    /** Called with the error when saving fails (a save never fails a turn). Default: ignore. */
    onPersistError?: (error: unknown) => void;
    /** `true` also saves a `stateless` agent (it is skipped by default, since its history is cleared around every run). */
    allowStateless?: boolean;
    /**
     * Refuse to load a saved session bigger than this (this agent's own after a restart, and its workers'): it throws
     * `SessionLoadError` and the files are not touched. No limit by default; positive numbers only.
     */
    loadLimits?: { maxMessages?: number; maxBytes?: number };
  };
  /**
   * How many times a run that FAILED for a transient reason (provider down or overloaded, timeouts, a cut stream, after
   * the provider layer's own `retry` gave up) is tried again from where it stopped, with a growing wait (5 s, 15 s, 45 s,
   * then 60 s). Default 3; `0` turns it off. Finished tool calls are not repeated. Never for aborts, bad config or input
   * (401/400/...), budgets or limits. Applies to `run()` and queued runs, not to `stream()`. The final response also reports the
   * tool calls, results, turns and token usage of the failed attempts (they happened and cost money).
   */
  runRetries?: number;
  /**
   * What happens to a run a crash cut off (needs `persist: { dir }` and the SAME `sessionId` after the restart).
   * `"automatic"` (default): the Agent continues it as soon as it is constructed (tool calls that already have a saved
   * result are not run again), then runs any prompts that were waiting. `"explicit"`: nothing runs until you call
   * `agent.resume()`; `agent.interrupted()` lists what was cut off.
   */
  resume?: "automatic" | "explicit";
  /**
   * Folder for everything Agent Accelerator writes to disk (`sessions/`,
   * `scheduled/`, `telemetry/`). Defaults to `setHome()`, then `.agent-accel/` in the working directory (set in code only).
   * An explicit `persist.dir` / `persist.file` still wins for sessions.
   */
  home?: string;
  // Additional options (all optional and additive).
  /**
   * Tool-selection control (`"auto"` default). `"none"` applies to
   * every turn of a run; `"required"` and a pinned tool (`{ tool: "name" }`)
   * apply to the FIRST model turn only, since forcing a tool call on every
   * turn would make a run unable to finish. `"validated"` (Google only) lets the
   * model decide whether to call a tool but makes it keep every call valid against
   * the tool's schema; it holds for the whole run. Other providers ignore it
   * with one warning.
   */
  toolChoice?: ToolChoiceOption;
  /** Google Interactions storage tier for the chain-TTL gate: `"free"` (23h, default) or `"paid"` (54d). */
  googleTier?: "free" | "paid";
  /** Maximum output tokens for one model call. */
  maxOutputTokens?: number;
  /**
   * Optional output schema (Zod, JSON Schema, or `{ name, schema, strict }`,
   * see `StructuredOutputOption`, stored as `unknown` so `zod`
   * stays optional for type-only consumers). Agent-level only; per-run
   * overrides are intentionally unsupported. When set, the model answer is
   * constrained to the schema on all providers and `AgentResponse.parsed`
   * carries the validated value.
   */
  output?: unknown;
  /** Retry policy for provider calls. */
  retry?: RetryPolicyConfig;
  /** Fetch implementation override (defaults to global `fetch`). */
  fetch?: typeof fetch;
  /** Provider/env overrides forwarded to key resolution. */
  env?: Record<string, string>;
  /**
   * Functions that run at four points of a run: `beforeTool` (block a call or change its arguments: approval gates),
   * `afterTool` (change a result: redaction), `beforeRequest` (reshape what is sent to the model, or replace the saved history) and
   * `onYield` (continue after a final answer). Workers inherit them. See {@link AgentHooks}.
   */
  hooks?: AgentHooks;
  /**
   * Telemetry options. `persist: true` appends every `telemetryBus` event (except full reasoning text). An event
   * that belongs to a persisted session (`data.sessionId`: tool events, resume and retry events) goes to
   * `<session folder>/telemetry.ndjson`, next to the session's journal; every other event goes to
   * `<home>/telemetry/<date>.ndjson`. Nothing is written outside the home. Off by default: the SDK writes nothing unless asked.
   */
  telemetry?: { persist?: boolean };
  /**
   * Local file policy. With `roots` set, every local-path media part must
   * resolve inside them (`[]` denies all local paths), including media a tool
   * returns with `toolContent`. Without it, local paths are unrestricted.
   */
  fileAccess?: { roots?: string[] };
  /**
   * Conversation handling when a run FAILS (aborts always keep partial
   * history). `"auto"` (default) restores the pre-run state unless a tool
   * already ran, since rolling back would erase the record of real side
   * effects and a retry would repeat them. `"rollback"` always restores;
   * `"keep"` never does.
   */
  onFailure?: "auto" | "rollback" | "keep";
  /**
   * What `AgentResponse.raw` keeps of the wire exchange. `"redacted"` (default):
   * URL, method, redacted headers and HTTP status, with request/response BODIES
   * replaced by a content-free summary so prompts, files and model output never
   * leak into logs via `toJSON()`. `true`: full bodies (debugging). `false`:
   * URL, method and status only.
   */
  captureRaw?: false | "redacted" | true;
  /**
   * Opt-in budgets, enforced PER RUN (counters restart with every `run`/`stream`)
   * and including sub-agent usage. Exceeding a cap throws `BudgetExceededError`
   * with the partial usage attached. `maxCostUsd` counts only priced usage:
   * models with unknown pricing contribute $0, never a guess.
   */
  budget?: Budget;
  /** Run + network limits. Turn/budget caps unlimited by default; network timeouts finite. */
  limits?: AgentRunLimits;
  /**
   * A spending cap for the WHOLE session, for its whole life: what the agent, all its workers (the `subagents` tool,
   * `agent.workers` at any depth, fixed `subagents`) and their model calls cost, added up in exact integer micro-USD.
   * Survives restarts: a persisted agent starts from what its saved sessions already spent. Once the total reaches
   * `maxCostUsd` or `maxTotalTokens`, running workers are stopped immediately and the next model call throws
   * `BudgetExceededError` ("Session budget reached"). Raise it with `agent.setSessionBudget(...)` to resume cleanly.
   * Scheduled actions are separate and never count. Models with unknown pricing add tokens and emit a one-time warning.
   */
  sessionBudget?: Pick<Budget, "maxCostUsd" | "maxTotalTokens">;
  /**
   * Replaces single prompts the SDK puts in front of the model (the reasoning directive, tool refusals, the worker
   * headers, the tool manuals ...). Every prompt you leave out keeps its default; see `DEFAULT_PROMPTS` for the names, the
   * shipped text and the `{{placeholders}}` the SDK fills in (an override without a required one, such as `{{text}}` of
   * `workerReplied`, throws `ConfigError`). Keeping the original text is recommended: it is what the SDK
   * is tested with, and a good reference for writing your own. Workers inherit it. A prompt is part of the cached prompt
   * prefix when it is in the system prompt or a tool description, so change it once, not per run.
   */
  prompts?: PromptOverrides;
  /**
   * Invoked synchronously when completed background sub-agent work automatically wakes an idle parent Agent.
   * Attach stream consumers to `stream` to observe the automatic wake-up response.
   */
  onWake?: BackgroundWakeHandler;
}

/** Context passed to `AgentConfig.onWake` / `agent.onWake(...)` when background sub-agents or tools wake an idle agent. */
export interface BackgroundWakeInfo {
  taskId: string;
  workerId: string;
  workerName: string;
  /** `"tool"` for a `background: true` tool call: `workerId` is the call's id, `workerName` the tool's name. */
  kind: "dynamic" | "fixed" | "tool";
  status: "completed" | "failed";
  /** Additional background task ids coalesced into this wake turn when multiple workers settled together. */
  taskIds: string[];
  /** The session the wake turn runs in: the one whose run started the sub-agents. Show the reply to that session. */
  sessionId: string;
}

/** Listener notified synchronously when an automatic background wake-up stream starts on an idle agent. */
export type BackgroundWakeHandler = (stream: AssistantMessageEventStream, info: BackgroundWakeInfo) => void;

/**
 * The part of an agent that an agent may edit (self-improvement): see {@link Agent.toConfig} and {@link Agent.fromConfig}.
 * Plain JSON. Every other setting (limits, budget, cache, thinking, keys, ...) stays with the developer.
 */
export interface EditableAgentConfig {
  /** `provider/model`; must be on the program's list (`setModels`) when the developer set one. */
  model?: string;
  /** System instructions. */
  instructions?: string;
  /** Names of tools, picked from the developer's tool pool (`base.tools` of `fromConfig`): a key there or a tool's `name`. */
  tools?: string[];
}

/** A run that a crash cut off, or a prompt that was still waiting to run (see {@link Agent.interrupted}). */
export interface InterruptedRun {
  /** The run's id; `""` for a waiting prompt, which never started. */
  runId: string;
  /** Epoch ms when the run began; `0` for a waiting prompt. */
  startedAt: number;
  /** Preview of the prompt that started it, or of the waiting prompt. */
  prompt: string;
  /** Names of tool calls it had asked for that have no result yet. */
  pendingToolCalls: string[];
  /** True for a prompt that was waiting (a steer or a queued follow-up) when the process stopped: `resume()` runs it after the cut-off runs. */
  waiting?: boolean;
}

/** Per-request + run limits. */
export interface AgentRunLimits {
  maxTurns?: number;
  /** Wall-clock time of one run; what is still running then is cancelled and the run fails with `BudgetExceededError`. */
  deadlineMs?: number;
  maxTotalTokens?: number;
  maxToolCallsPerRun?: number;
  /** Network timeouts in ms. Defaults 300 000 / 120 000 / 300 000. `0` or `Infinity` turns one off. */
  requestTimeoutMs?: number;
  firstByteTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
}

/** Developer policy for mid-session new-query insertion while a run is active. */
export type MidSessionMode = "steer" | "queue" | "auto";

/** Developer policy for prompts that arrive while a run is active. */
export interface MidSessionConfig {
  /**
   * Which mid-session method is allowed while a run is active:
   * - `"steer"`: only steer (inject into current turn) is allowed.
   * - `"queue"`: only queue (next-turn follow-up) is allowed.
   * - `"auto"` (default): caller/user picks per message via `enqueue` or `steer()`/`queue()`.
   */
  whenBusy?: MidSessionMode;
  /** Max queued (follow-up) requests buffered while busy. Extra `queue()` calls throw. Defaults to 20. */
  maxQueued?: number;
  /** Max steer prompts buffered for the active run. Extra `steer()` calls throw. Sub-agent results do not count. Defaults to 20. */
  maxSteers?: number;
}

/** A fixed sub-agent written as data in `subagents: [...]`: the SDK builds a plain `Agent` from it. */
export interface SubAgentSpec {
  /** The name of the delegation tool the model calls (cleaned like any tool name). */
  name: string;
  /** What the model reads to decide when to call this sub-agent. */
  description: string;
  /** The sub-agent's system prompt. */
  instructions: string;
  /** Its model. Omitted: the worker model (`dynamicSubagents.model`, else the saved or default `sub_agent_model`), never the main model. */
  model?: AgentConfig["model"];
  /** Its own tools. Omitted: none. */
  tools?: AgentConfig["tools"];
}

/** Developer-configured policy for LLM-spawned dynamic sub-agents. */
export interface DynamicSubagentsConfig {
  /** Adds the `subagents` tool (spawn, message, steer, close, list persistent workers). Defaults to true when the object is present; `agent.workers` works either way. */
  enabled?: boolean;
  /**
   * Lets the Main Agent schedule dynamic sub-agents to run later (once or on
   * repeat) via the `scheduled_actions` and `get_datetime` tools. Off by
   * default: without it no tool, clock or timer exists. Needs a worker model.
   */
  allowScheduledActions?: boolean;
  /** Developer-only worker model. Never choosable by the Main Agent LLM. Omitted: the saved choice, else the default worker model (`setSubAgentModel` / `setModels`). */
  model?: string | ModelSpec | ModelProviderInstance;
  /** Max workers that may be open at once on this agent (the model must close one before spawning another). Default: no limit; set a whole number >= 1 to cap it. */
  maxSpawn?: number;
  /** Fixed reasoning level for all dynamic workers. The Main Agent cannot override it. Falls back to the parent level when omitted. */
  thinking?: ThinkingLevel;
  /**
   * Spending cap of EACH chat worker (the `subagents` tool and `agent.workers`), set as that worker's own per-run
   * `budget`: a spawn or a message is one run, and the usage of the worker's own workers counts toward it. Exceeding it
   * fails that call with a budget error and leaves the worker open. Default: unlimited. Models with unknown pricing count
   * $0 toward `maxCostUsd`. Passed down to the workers' own workers. Scheduled actions have their own cap:
   * `scheduledActionBudget`.
   */
  workerBudget?: Pick<Budget, "maxCostUsd" | "maxTotalTokens">;
  /**
   * Spending cap of EACH scheduled-action run, set as that run's own per-run `budget` (attempts included: a retry is part
   * of the same run). Scheduled actions are detached from the session, so neither `workerBudget` nor `sessionBudget` applies to
   * them. Exceeding it records a failed run. Default: unlimited. Models with unknown pricing count $0 toward
   * `maxCostUsd`.
   */
  scheduledActionBudget?: Pick<Budget, "maxCostUsd" | "maxTotalTokens">;
  /**
   * How many levels of workers may exist below this agent. Default: no limit. `1` = workers cannot start workers of their
   * own; `3` = a worker may start workers that start workers. A worker with levels left gets its own `subagents` tool, and
   * its children can only be granted the tools the worker itself was granted. A whole number >= 1, or omit it for no limit.
   */
  maxDepth?: number;
  /** Tool pool available to dynamic workers. Workers receive zero tools unless the Main Agent grants a per-task `tools` subset by name. */
  tools?: Record<string, ToolDefinition> | ToolDefinition[];
  /**
   * Longest a SCHEDULED ACTION's run may take, in ms (the `subagents` tool and `agent.workers` have no timeouts). An
   * action can set its own shorter `timeoutMs`; this is the ceiling for it, and the limit for actions that set none.
   * Default: no limit (`0` and `Infinity` mean the same).
   */
  workerTimeoutMs?: number;
}

/** Per-run overrides for {@link Agent.run}, {@link Agent.ask}, and {@link Agent.stream}. */
export interface AgentRunOptions {
  /** Per-run reasoning level (a bare level or `{ level }`), validated against the selected model. */
  thinking?: ThinkingOption;
  /** Return a streaming object instead of waiting for a final response. */
  stream?: boolean;
  /** Cancels provider, tool, and sub-agent work. */
  signal?: AbortSignal;
  /** Overrides the agent session for this run. */
  sessionId?: string;
  /** Context added only to this user turn, preserving the stable system prompt. */
  additionalContext?: string;
  /**
   * Mid-session method to use when this call arrives while another run is active.
   * Only honored when `midSession.whenBusy` is `"auto"` (default). When the developer
   * enforces `"steer"` or `"queue"`, that policy wins and this field is ignored.
   * When idle, this field is ignored and the call runs immediately.
   * Defaults to `"queue"` (finish current turn, run as next turn).
   * `"interrupt"` is honored in every mode: it stops the active run (provider request, tools, workers) and starts this
   * prompt as the next run, ahead of queued follow-ups.
   */
  enqueue?: "steer" | "queue" | "interrupt";
  /** Headers merged for this run only. */
  headers?: Record<string, string>;
  /**
   * Makes the submit idempotent (`run`, `queue`, `steer`, `ask`): sending the same `requestId` again returns the FIRST
   * submission's result instead of running again, so a retried webhook or timer does not run twice. It is remembered while
   * this Agent object lives (the last 1000 ids). A submission that fails or is aborted is forgotten, so a retry runs again. Not
   * available on `stream()`. A string of 1 to 200 characters.
   */
  requestId?: string;
  /** Called for each text delta as it streams (only when stream:true). */
  onDelta?: (delta: string, event: import("./response.ts").StreamEvent) => void;
  /** Called for each thinking/reasoning delta (only when stream:true). */
  onThinkingDelta?: (delta: string, event: import("./response.ts").StreamEvent) => void;
  /** Called for every stream event (text_delta, thinking_delta, tool_call_complete, subagent_complete, etc.). */
  onEvent?: (event: import("./response.ts").StreamEvent) => void;
  /** Called after every model/tool turn with a turn summary (also drives sub-agent step logs + durable persistence). */
  onTurn?: (turn: AgentTurnEvent) => void;
  // Per-run knobs (all optional, additive; `output` intentionally
  // omitted here — it is agent-level only, see AgentConfig.output).
  /** Per-run tool-selection override. */
  toolChoice?: ToolChoiceOption;
  /** Per-run output-token cap. */
  maxOutputTokens?: number;
  /** `true` lets a turn that produced reasoning but no answer text return the reasoning as its answer (default: the empty text is returned as is). */
  thinkingAsAnswerFallback?: boolean;
  /** Per-run retry override. */
  retry?: RetryPolicyConfig;
  /** Per-run fetch override. */
  fetch?: typeof fetch;
  /** Per-run env overrides. */
  env?: Record<string, string>;
}

/** Turn summary emitted to `AgentRunOptions.onTurn` after each loop turn. */
export interface AgentTurnEvent {
  /** 1-based turn count within this run. */
  turns: number;
  /** Assistant text produced this turn, if any. */
  text?: string;
  /** Reasoning produced this turn, if any. */
  thinking?: string;
  /** Tool calls requested this turn, if any. */
  toolCalls?: Array<{ id: string; name: string }>;
  /** Tool results executed this turn, if any. */
  toolResults?: Array<{ id: string; name: string; isError?: boolean }>;
  /** Timing breakdown for this turn (hooks, LLM phases, tools, sub-agents). */
  timing?: TurnTimingTrace;
}

/** Optional run budgets enforced by delegation helpers. All fields default to unlimited. */
export interface Budget {
  /** Maximum total cost in USD across this agent + spawned workers. */
  maxCostUsd?: number;
  /** Maximum total tokens across this agent + spawned workers. */
  maxTotalTokens?: number;
  /** Maximum duration in ms of one piece of work: the run, its sub-agents and the turns that read their answers. */
  maxDurationMs?: number;
  /** Maximum sub-agents started in one piece of work: fixed `subagents`, the `subagents` tool or `agent.workers.spawn`. */
  maxTotalSubagents?: number;
}

/** Mutable counters backing a {@link Budget}. Stored on the agent instance (untyped `budgetState`). */
export interface BudgetState {
  /** Workers spawned so far (incremented by `reserveSpawn`). */
  spawned: number;
  /** Accumulated total tokens charged via `chargeBudgetUsage`. */
  totalTokens: number;
  /** Accumulated total cost in USD charged via `chargeBudgetUsage`. */
  totalCostUsd: number;
  /** Monotonic start time (`nowMs()` clock) for `maxDurationMs` checks. */
  startedAtMs: number;
}

/** Run lineage attached to sub-agent metadata: a worker's own workers have its `runId` as their `parentRunId`. */
export interface SubAgentRunIds {
  /** The id of this worker call's run. */
  runId?: string;
  /** One more id of this worker call (`newTurnId`). */
  turnId?: string;
  /** The run that started the worker: the calling agent's run in progress, or the calling worker's `runId`. Unset when the call came from outside a run. */
  parentRunId?: string;
  /** The run at the top of the worker tree: the run of the agent you called. Unset when the call came from outside a run. */
  rootRunId?: string;
}
