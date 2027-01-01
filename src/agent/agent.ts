import type {
  AgentConfig,
  AgentHooks,
  EditableAgentConfig,
  AgentRunOptions,
  MidSessionConfig,
  ToolChoiceOption,
  RetryPolicyConfig,
  Budget,
  InterruptedRun,
  BackgroundWakeHandler,
  BackgroundWakeInfo,
} from "../types/agent.ts";
import type { ProviderRequestOptions } from "../types/model.ts";
import type { TokenUsage } from "../types/core.ts";
import { noop } from "../utils/noop.ts";
import type { ToolDefinition, ToolExecutionContext, ToolResultRecord, BackgroundToolCall } from "../types/tool.ts";
import { isSubagentResult } from "../tools/subagent-result.ts";
import {
  CACHE_OPTIONS,
  type ThinkingLevel,
  type ThinkingConfig,
  type CacheOption,
  type ServiceTier,
} from "../types/core.ts";
import type { ContentPart, Message } from "../types/message.ts";
import { AgentResponse, type StreamEvent, type SubAgentExecutionMetadata } from "../types/response.ts";
import type { RunTimingTrace, SubagentTimingRef, TurnTimingTrace, WorkTimingTrace } from "../types/timing.ts";
import { closeWorkTiming, extendWorkTiming, roundDurationMs, summarizeRunTiming } from "../session/timing.ts";
import { AssistantMessageEventStream, type StreamEventListener } from "../streaming/event-stream.ts";
import { AgentContext, deepCloneValue } from "./context.ts";
import { resolveAgentModel } from "../providers/registry.ts";
import { buildAgentTools } from "./delegation.ts";
import { isRecord } from "../utils/guards.ts";
import { createSubagentsTool } from "./subagents-tool.ts";
import { type WorkerCompletionEvent, type WorkerReply, WorkerRegistry, savedSpend } from "./workers.ts";
import {
  buildSubAgentConfig,
  DEFAULT_MAX_DEPTH,
  isWorkerConfig,
  normalizeToolMap,
  resolveDynamicModelInput,
  resolveMainModel,
} from "./worker.ts";
import * as path from "node:path";
import { registerAgent, ScheduledActions, unregisterAgent } from "../scheduler/scheduler.ts";
import { resolveHome } from "../utils/home.ts";
import { persistTelemetry, registerSessionFolder, unregisterSessionFolder } from "../telemetry-file.ts";
import { lockFolder, unlockFolder } from "../utils/durable.ts";
import { createScheduledActionsTool, getDatetimeTool } from "../scheduler/tool.ts";
import { fillPrompt, resolvePrompts, type Prompts } from "../prompts/prompts.ts";
import {
  buildProviderOptions,
  normalizeThinking,
  type ProviderOptionSource,
  resolveAgentLimits,
  resolveEffectiveThinking,
  levelOfThinking,
  type AgentRunLimits,
} from "./options.ts";
export { normalizeThinking, resolveEffectiveThinking };
export type { AgentRunLimits };
import { NamedSessions } from "./named-sessions.ts";
import { checkModelAllowed, importSessionInto } from "./agent-session.ts";
import { doPersist, persistNow } from "./agent-persist.ts";
import { listTrackedSubAgents, mergeSubagentTraces, trackSubAgent } from "./agent-tracking.ts";
import { BackgroundTools, toolDelivery } from "./background-tools.ts";
import { RunControl, isPiped, type QueuedPrompt } from "./run-control.ts";
import { BackgroundWakeController, formatBackgroundDelivery, type WakeDeliveryItem } from "./background-wake.ts";
import { BackgroundTaskStore } from "../session/background.ts";
import type { BackgroundTaskRecord } from "../types/background.ts";
import { UsageLimit, checkUsageLimitConfig } from "./usage-limit.ts";
import { mergeCap } from "./defaults.ts";
import { chosenCompactionModel, getModelCompactionConfig } from "../config/models.ts";
import { getModelFromCatalog } from "../models/catalog.ts";
import { compactionAtSetting, compactionPercentSetting } from "../config/settings.ts";
import {
  checkCompactionPercent,
  checkContextWindow,
  parseCompactionTokens,
  resolveCompactionThreshold,
  type ResolvedCompaction,
} from "../config/compaction.ts";
import { resolveHooks } from "./hooks.ts";
import { applyEditable, toEditableConfig } from "./config-blocks.ts";
import {
  assertNoToolCollisions,
  executeToolCalls,
  resolveTool,
  type BackgroundToolLauncher,
} from "../tools/executor.ts";
import {
  type AgentLoopConfig,
  type RunAttempts,
  runAgentLoop,
  streamAgentLoop,
  unfinishedToolCalls,
  closeUnfinishedToolCalls,
  endsWithStop,
  accumulateUsage,
  type SteerEntry,
} from "./loop.ts";
import { isRetryableRun, readRetryAfterMs, sleep } from "../utils/retry.ts";
import { createSessionId, newRunId, previewPrompt, createTrackingId } from "../utils/session.ts";
import { subscribeToSubAgentForSessions, type SubAgentTrace } from "./delegation.ts";
import { reportImageCallsTo, type ImagePriceSource } from "../image/spend.ts";
import {
  addImageCall,
  addTurn,
  buildUsageReport,
  emptyUsage,
  foldOldNodes,
  mergeUsage,
  modelName,
  readFixedUsage,
  readUsage,
  type UsageNode,
  type UsageReport,
  type UsageTotals,
  MAX_COUNTED_RUNS,
} from "../session/usage.ts";
import {
  sessionDirFor,
  loadSessionDir,
  loadSessionFile,
  priceUsage,
  type SessionRunMark,
  type SessionRunEnd,
  type SessionPending,
  type SessionToolRecord,
} from "../session/store.ts";
import { SessionJournal } from "../session/journal.ts";
import { telemetryBus } from "../telemetry.ts";
import { ToolLogs, type ToolLogWriter } from "../session/tool-log.ts";
import { clearSessionRouting, normalizeStructuredOutput, providerStateKey } from "../providers.ts";
import type { ModelSpec, StructuredOutputSpec } from "../types/model.ts";
import type { ModelProviderInstance, OwnConnection } from "../providers/registry.ts";
import { clearInteractionChains } from "../providers/google.ts";
import { validateModelThinking, ensureModelCatalogFresh } from "../models/catalog.ts";
import { buildSessionData, type PersistedAgentSession, type SessionTotals } from "../session/store.ts";
import { SessionTelemetry } from "../session/store.ts";

import { ConfigError, ValidationError, isAbortError, abortError } from "../types/errors.ts";

/**
 * Disposers for the manual user-signal forward listeners (fallback when
 * `AbortSignal.any` is unavailable). Keyed by run controller so no expando
 * properties are attached to AbortController instances.
 */
const mergeDisposers = new WeakMap<AbortController, () => void>();

// How many workers started by the copies of one fixed worker are listed one by one in `usageReport()`; the oldest past this fold into one line (totals stay exact).
const MAX_COPIED_WORKER_NODES = 1000;
/** Waits before run retry 1, 2, 3 ... (the last one repeats). Module-level so tests can shrink it; not public API. */
export const RUN_RETRY_DELAYS_MS: number[] = [5_000, 15_000, 45_000, 60_000];

/** Thrown when dynamic sub-agent spawning is enabled without an explicit model. */
export class SubAgentModelError extends ConfigError {
  readonly parentModel?: string;

  /**
   * Creates a configuration error with the missing sub-agent model and a
   * concrete fix for the parent model setup.
   *
   * @param parentModel The parent model that attempted to enable delegation.
   */
  constructor(parentModel?: string) {
    const parentName = parentModel || "your main model";
    const formatted =
      `[Agent Accelerator] Missing Configuration: a sub-agent model is required when dynamic sub-agents are enabled. ` +
      `Main Agent Model: ${parentName}. ` +
      `Dynamic sub-agent delegation was enabled (dynamicSubagents.enabled), but no model was assigned for sub-agents. ` +
      `Fix: pass dynamicSubagents.model in Agent config, or set a default worker model with setModels() or setSubAgentModel().`;

    super(formatted, { parentModel: parentName });
    this.name = "SubAgentModelError";
    this.parentModel = parentModel;

    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, SubAgentModelError);
    }
  }
}

/**
 * Stateful, tool-capable LLM agent with unified provider routing.
 *
 * @example
 * ```ts
 * const agent = new Agent({
 *   model: "google/gemini-3.5-flash-lite",
 *   instructions: "Be concise and factual.",
 *   tools: { get_status },
 * });
 * const response = await agent.run("Check the status");
 * console.log(response.text);
 * ```
 */
export class Agent {
  /** Display name. */
  readonly name: string;
  /** Delegation/tool description. */
  readonly description: string;
  /** Stable system instructions. */
  instructions: string;
  /** The SDK prompts in use: the shipped defaults with `AgentConfig.prompts` applied. */
  readonly prompts: Prompts;
  /** Original model string or catalog spec used for resolution. */
  readonly modelStringOrSpec: string | ModelSpec;
  /** Configured dynamic sub-agent model, if enabled. */
  readonly subagentModel?: string | ModelSpec;
  /** The `ModelProvider.*` result the worker model came as, with its own key, address and level. @internal */
  readonly workerHelper?: ModelProviderInstance;
  /** Normalized dynamic sub-agent spawning policy. */
  readonly dynamicSubagents?: {
    enabled: boolean;
    model?: string | ModelSpec;
    /** Open workers at once; `Infinity` (the default) = no limit. */
    maxSpawn: number;
    thinking?: ThinkingLevel;
    tools: Record<string, ToolDefinition>;
    /** Longest a scheduled run may take, in ms; `Infinity` (the default) = no limit. */
    workerTimeoutMs: number;
    /** Scheduled actions (`scheduled_actions` + `get_datetime` tools) are on. */
    allowScheduledActions: boolean;
    /** Levels of workers allowed below this agent; `Infinity` (the default) = no limit. */
    maxDepth: number;
  };
  /** Home folder for everything written to disk (`sessions/`, `scheduled/`, `telemetry/`). */
  readonly home: string;
  /** Registered model-callable tools. */
  readonly tools: Record<string, ToolDefinition> = {};
  /** Normalized reasoning configuration. */
  readonly thinkingConfig?: ThinkingConfig;
  /** Canonical structured-output request (raw `AgentConfig.output`). */
  readonly output?: unknown;
  /** Normalized structured-output spec sent to providers. */
  readonly outputSpec?: StructuredOutputSpec;
  /** Prompt-cache lifetime (see `AgentConfig.cache`); unset = provider default. */
  readonly cache?: CacheOption;
  /** Provider service tier. */
  readonly serviceTier?: ServiceTier;
  /**
   * Local-file policy. `roots` set: every local-path media part must resolve
   * inside them (`[]` denies all paths). Unset: local paths are unrestricted.
   */
  readonly fileAccess?: { roots?: string[] };
  /** Failure policy for the conversation (see `AgentConfig.onFailure`). */
  readonly onFailure: "auto" | "rollback" | "keep";
  /** Wire-capture policy for `AgentResponse.raw` (default `"redacted"`: bodies replaced by a content-free summary). */
  readonly captureRaw?: false | "redacted" | true;
  /** Constructor config, kept so {@link Agent.fork} can build isolated copies. */
  private readonly forkConfig: AgentConfig;
  /** The `subagents: [...]` workers as Agents, each with the name it is listed under. */
  private fixedList: Array<{ name: string; worker: Agent }> = [];
  /** The hooks of this agent (`AgentConfig.hooks`), checked at construction; workers inherit them. */
  readonly hooks?: AgentHooks;
  /** Compaction percentage override for this agent (`10`–`95`). */
  readonly compactionAtPercent?: number;
  /** Compaction token threshold override for this agent. */
  readonly compactionAt?: number;
  /** Explicit context window override for this agent (tokens). */
  readonly contextWindow?: number;
  /** Google chain-TTL tier (`free` 23h default / `paid` 54d). */
  readonly googleTier?: "free" | "paid";
  /** Per-call defaults forwarded to providers; per-run options override them. */
  private readonly callDefaults: {
    toolChoice?: ToolChoiceOption;
    maxOutputTokens?: number;
    retry?: RetryPolicyConfig;
    env?: Record<string, string>;
    fetch?: typeof fetch;
  };
  /** Maximum model/tool turns per run. */
  readonly maxTurns: number;
  /** Session ID used for history and cache affinity. */
  readonly sessionId: string;
  /** Explicit API key override. */
  readonly apiKey?: string;
  /** Explicit provider endpoint override. */
  readonly baseUrl?: string;
  /** The address and keys this Agent brings itself, read when its model string is resolved. @internal */
  readonly ownConnection: OwnConnection;
  /** Headers applied to requests. */
  readonly customHeaders?: Record<string, string>;
  /** Mutable conversation context. */
  readonly context: AgentContext;
  /** True while this Agent, a worker, is settling its task: the answers of its own workers are delivered to it. @internal */
  collectingResults = false;
  /** Whether history is cleared around each run. */
  readonly stateless: boolean;
  /** Durable persistence target: session file rewritten after every step. */
  readonly persistConfig?: AgentConfig["persist"];
  /** Mid-session queue policy for new queries arriving while a run is active. */
  readonly midSessionConfig: Required<Pick<MidSessionConfig, "whenBusy">> & MidSessionConfig & { maxSteers?: number };
  /** Max buffered steer entries per run (default 20). */
  readonly maxSteers: number;
  /**
   * Normalized run limits. From `AgentConfig.limits`;
   * sub-agents inherit these unless overridden. `maxTurns`/`deadlineMs`/
   * `maxToolCallsPerRun` default to unlimited; timeouts default to
   * request 300s / first-byte 120s / idle 300s (tolerate reasoning).
   */
  readonly runLimits: AgentRunLimits;
  /** The active run and the waiting queue (see `run-control.ts`). */
  private readonly rc: RunControl;
  /** Keys this Agent's provider state (server-side chains, routing) apart from other Agents on the same session id. @internal */
  readonly stateOwner: string = createTrackingId().slice(0, 12);
  /** Named session contexts for `sessionId` runs (LRU 100 + TTL). */
  private readonly named: NamedSessions = new NamedSessions(
    () => this.sessionId,
    () => this.context,
    () => new AgentContext(this.getFullInstructions()),
    (id) => providerStateKey(id, this.stateOwner)
  );
  /** Coalesced persistence single-flight flag. */
  persistScheduled = false;
  /** Step journal of the persisted session folder (dir mode only). */
  journal?: SessionJournal;
  /** Log files of tool calls in the persisted session folder (dir mode only). */
  private toolLogs?: ToolLogs;
  private toolLogsDir?: string;
  /** Live traces of the workers this agent started, by tracking id (saved with the session). @internal */
  subagentTraces: Record<string, SubAgentTrace> = {};
  /** The session this agent was started from, for a worker (set by the registry or `fork`). @internal */
  parentSessionId?: string;
  /** For a worker: the id of the call it is answering and of the run at the top of its worker tree (set by the registry or a fixed-worker call before the run). @internal */
  workerLineage?: { runId: string; rootRunId?: string };
  /** Where each run of the default session began (saved with the session). @internal */
  readonly runMarks: SessionRunMark[] = [];
  /** Tool calls finished in the current run; saved the moment each finishes so a crash never repeats them. @internal */
  readonly toolRecords: SessionToolRecord[] = [];
  /** What this agent spent on its OWN model calls (workers keep their own); saved with the session. @internal */
  readonly usageTotals: UsageTotals = emptyUsage();
  /** The run in flight (its mark has no ending yet, but it is not "interrupted"). */
  private activeMark?: SessionRunMark;
  /** The piece of work still going on after the last run ended (background sub-agents running, or prompts waiting), if any; the next run joins it. */
  private workSpan?: WorkTimingTrace;
  /** Why `workSpan` is still open: a background sub-agent (running or about to wake the agent) or a waiting prompt. */
  private workHeld?: "background" | "queue";
  /** When the last run of `workSpan` ended (wall clock): where the work ends if nothing is left to hold it. */
  private workLastAt?: number;
  /** The work each run was joined to when it started (unset = it started new work), and what held it open when it ended. */
  private readonly workBefore = new WeakMap<SessionRunMark, WorkTimingTrace | undefined>();
  private readonly workHold = new WeakMap<SessionRunMark, "background" | "queue" | undefined>();
  /** True while a wake turn is being started, so its run joins the open work instead of judging it. */
  private startingWakeRun = false;
  /** A stateless Agent's run histories that sub-agents have yet to report to, by task id. */
  private readonly launchHistories = new Map<string, Message[]>();
  /** What the stateless wake turn being started goes on from. */
  private wakeHistory: Message[][] = [];
  /** The `background: true` tool calls still running. */
  private readonly toolTasks: BackgroundTools;
  /** A one-shot SDK worker (a scheduled run): nothing can reach it later, so its tools never run in the background. */
  private readonly oneShot: boolean;
  /** What to do with a cut-off run at construction (see `AgentConfig.resume`). */
  private readonly resumeMode: "automatic" | "explicit";
  /** How often a failed run is tried again (see `AgentConfig.runRetries`). */
  private readonly runRetries: number;
  /** Set by `close()`: the agent runs nothing more. */
  private closed = false;
  /** The resume in flight, so a second `resume()` returns the same promise. */
  private resuming?: Promise<AgentResponse | undefined>;
  private workerRegistry?: WorkerRegistry;
  private readonly wakeListeners = new Set<BackgroundWakeHandler>();
  private readonly wakeController: BackgroundWakeController;
  /** The workers that the per-call copies of this agent (as a fixed worker) started, as usage nodes; kept so `usageReport()` lists them. */
  private readonly copiedWorkers: UsageNode[] = [];
  /** What the per-call copies of this agent (as a fixed worker) spent; kept apart from its own calls, so a restored session never doubles them. */
  private readonly copiedUsage: UsageTotals = emptyUsage();
  /** The runs already added to `copiedUsage` (their worker ids), newest last. */
  private readonly countedRuns: string[] = [];
  /** Saved fixed-worker spending whose worker is no longer in `subagents` (renamed or removed); kept so the total stays exact. */
  private readonly orphanFixed: UsageNode[] = [];
  /** What this agent's `imageTool`s spent, one node per tool name (saved in the fixed tree as role "image"). */
  private readonly imageUsage = new Map<string, UsageNode>();
  /** The spending of this agent's fixed workers as a usage tree, for the snapshot and the journal; an own property so a `{ ...agent }` copy keeps it. @internal */
  readonly fixedUsage: () => UsageNode[] = () => this.fixedUsageNodes();
  /** The session-wide spending cap this agent counts into and checks against: its own (`sessionBudget`) or the root's, handed down to workers. @internal */
  chat?: UsageLimit;
  /** True for the agent that created `chat` from its own `sessionBudget` (the root of the session). */
  private ownsChat = false;
  /** Models for which `model.pricing_missing` has already been warned on this agent. */
  private readonly warnedMissingPricing = new Set<string>();
  private scheduledActions?: ScheduledActions;
  /** Submissions by `requestId` (insertion order, oldest dropped past the cap): the first call's promise and a preview of its prompt. */
  private readonly submissions = new Map<string, { promise: Promise<AgentResponse>; prompt: string }>();

  /**
   * Creates an agent and registers its model, tools, cache, and delegation settings.
   *
   * @param config Agent configuration. `model` may be a provider/model string,
   * a catalog spec, or a model-provider instance.
   *
   * @example
   * ```ts
   * const agent = new Agent({
   *   model: "google/gemini-3.5-flash-lite",
   *   instructions: "Be concise and factual.",
   *   thinking: "medium",
   *   tools: { get_status },
   * });
   *
   * const response = await agent.run("Check the status");
   * console.log(response.text);
   * ```
   */
  constructor(config: AgentConfig) {
    this.name = config.name || "Agent";
    this.description = config.description || "AI Agent powered by Agent Accelerator";
    this.instructions = config.instructions || "";
    this.prompts = resolvePrompts(config.prompts);
    // Workers and scheduled runs the SDK builds never take developer defaults (the spending-cap settings).
    const takesDefaults = !isWorkerConfig(config);
    if (config.sessionBudget !== undefined) {
      const problem = checkUsageLimitConfig(config.sessionBudget);
      if (problem) throw new ConfigError(`[Agent Accelerator] Invalid sessionBudget: ${problem}.`);
    }
    const chatCap = mergeCap("sessionBudget", config.sessionBudget, takesDefaults);
    if (chatCap) {
      this.chat = new UsageLimit(chatCap);
      this.ownsChat = true;
    }
    this.home = resolveHome(config.home);
    // Unified model resolution (shared with workers): supports
    // ModelProviderInstance {model,apiKey,...} and ModelSpec {id,provider}; no model = the choice saved in this home.
    const { modelStringOrSpec, rawModel } = resolveMainModel(config.model, this.home);
    this.modelStringOrSpec = modelStringOrSpec as string | ModelSpec;
    const modelHelper = (
      typeof rawModel === "object" && rawModel !== null && "model" in rawModel ? rawModel : undefined
    ) as ModelProviderInstance | undefined; // a `ModelProvider.*` result carries its own key, endpoint and level
    this.apiKey = modelHelper?.apiKey || config.apiKey;
    this.baseUrl = modelHelper?.baseUrl || config.baseUrl;
    this.ownConnection = { apiKey: this.apiKey, baseUrl: this.baseUrl, env: config.env };
    checkModelAllowed(modelStringOrSpec, this.ownConnection); // fail at construction, not at the first run
    const dynRaw = config.dynamicSubagents;
    // Worker model: dynamicSubagents.model, else the saved or default worker model.
    const dynModel = resolveDynamicModelInput(dynRaw, this.home);
    this.subagentModel = dynModel;
    const rawWorker = (dynRaw as { model?: unknown } | undefined)?.model;
    this.workerHelper =
      typeof rawWorker === "object" && rawWorker !== null && "model" in rawWorker
        ? (rawWorker as ModelProviderInstance)
        : undefined;
    if (dynRaw) checkModelAllowed(dynModel, this.ownConnection); // the developer's worker model must be on the list too
    const dynEnabled = dynRaw ? (dynRaw.enabled ?? true) : false;
    if (dynRaw) {
      const dynTools = normalizeToolMap(
        (dynRaw as { tools?: Record<string, ToolDefinition> | ToolDefinition[] }).tools
      );
      const rawDepth = (dynRaw as { maxDepth?: unknown }).maxDepth;
      // Depth is unlimited unless the developer sets a cap (a whole number >= 1; Infinity also means unlimited).
      if (
        rawDepth !== undefined &&
        rawDepth !== Infinity &&
        !(Number.isInteger(rawDepth) && (rawDepth as number) >= 1)
      ) {
        throw new ConfigError(
          `[Agent Accelerator] Invalid dynamicSubagents.maxDepth ${JSON.stringify(rawDepth)}: expected a whole number >= 1, or omit it for no limit; set dynamicSubagents.enabled: false to turn workers off.`
        );
      }
      // Open workers are unlimited unless the developer sets a cap (a number >= 1; Infinity also means unlimited).
      const rawMax = (dynRaw as { maxSpawn?: unknown }).maxSpawn;
      if (rawMax !== undefined && (typeof rawMax !== "number" || Number.isNaN(rawMax))) {
        throw new ConfigError(
          `[Agent Accelerator] Invalid dynamicSubagents.maxSpawn ${JSON.stringify(rawMax)}: expected a whole number >= 1, or omit it for no limit.`
        );
      }
      const maxSpawn = rawMax === undefined || rawMax === Infinity ? Infinity : Math.max(1, Math.floor(rawMax));
      // Only scheduled actions are timed: no limit unless the developer sets one (0 and Infinity mean none).
      const rawTimeout = (dynRaw as { workerTimeoutMs?: unknown }).workerTimeoutMs;
      if (rawTimeout !== undefined && (typeof rawTimeout !== "number" || Number.isNaN(rawTimeout) || rawTimeout < 0)) {
        throw new ConfigError(
          `[Agent Accelerator] Invalid dynamicSubagents.workerTimeoutMs ${JSON.stringify(rawTimeout)}: expected a number of milliseconds > 0, or omit it (0 and Infinity mean no limit).`
        );
      }
      const workerTimeoutMs = !rawTimeout ? Infinity : Math.max(1, Math.floor(rawTimeout));
      this.dynamicSubagents = {
        enabled: dynEnabled,
        model: dynModel,
        maxSpawn,
        thinking: dynRaw.thinking,
        tools: dynTools,
        workerTimeoutMs,
        allowScheduledActions: dynRaw.allowScheduledActions === true,
        maxDepth: (rawDepth as number | undefined) ?? DEFAULT_MAX_DEPTH,
      };
    }
    this.customHeaders = config.headers;
    this.maxTurns =
      config.maxTurns === undefined || config.maxTurns === 0 || config.maxTurns === Infinity
        ? Infinity
        : Number.isFinite(config.maxTurns as number)
          ? Math.max(1, Math.floor(config.maxTurns as number))
          : Infinity;
    this.sessionId = config.sessionId || createSessionId();
    // `persist: {}` (neither dir nor file) means the default sessions folder under home.
    this.persistConfig =
      config.persist && !config.persist.dir && !config.persist.file
        ? { ...config.persist, dir: path.join(this.home, "sessions") }
        : config.persist;
    // "steer" and "queue" are enforced; anything else is "auto".
    const whenBusy = config.midSession?.whenBusy;
    const rawMaxQueued = config.midSession?.maxQueued;
    const rawMaxSteers = config.midSession?.maxSteers;
    this.midSessionConfig = {
      whenBusy: whenBusy === "steer" || whenBusy === "queue" ? whenBusy : "auto",
      ...(Number.isFinite(rawMaxQueued) && (rawMaxQueued as number) >= 0
        ? { maxQueued: Math.floor(rawMaxQueued as number) }
        : { maxQueued: 20 }),
      ...(Number.isFinite(rawMaxSteers) && (rawMaxSteers as number) >= 0
        ? { maxSteers: Math.floor(rawMaxSteers as number) }
        : { maxSteers: 20 }),
    };
    // Bound on buffered steer entries (default 20).
    this.maxSteers = this.midSessionConfig.maxSteers ?? 20;
    const self = this;
    this.rc = new RunControl({
      persistNow: () => this.persistNow(),
      onIdle: () => {
        this.wakeController.flushWaiting();
        this.settleIdleWork();
      },
      startNonStreamingRun: (prompt, options) => this.startNonStreamingRun(prompt, options),
      startStreamingRun: (prompt, options) => this.startStreamingRun(prompt, options),
      get midSessionConfig() {
        return self.midSessionConfig;
      },
      maxSteers: this.maxSteers,
    });
    if (typeof config.onWake === "function") this.wakeListeners.add(config.onWake);
    this.wakeController = new BackgroundWakeController({
      get sessionId() {
        return self.sessionId;
      },
      get isClosed() {
        return self.closed;
      },
      get takesResults() {
        return self.parentSessionId === undefined || self.collectingResults;
      },
      prompts: this.prompts,
      get activeRunSession() {
        return self.rc.current?.sessionId;
      },
      backgroundStore: () => this.backgroundTaskStore(),
      injectBusyCompletion: (prompt, sessionId, on) => this.injectBackgroundCompletion(prompt, sessionId, on),
      saveNow: () => this.flushPersist(),
      startWakeTurn: (prompt, metadata, info) => this.startBackgroundWakeTurn(prompt, metadata, info),
    });
    this.oneShot = isWorkerConfig(config) && config.stateless === true;
    this.toolTasks = new BackgroundTools(
      this.prompts,
      (item) => this.wakeController.deliverItems([item]),
      // A named session lives in memory, so its calls are not saved.
      (sessionId) => (sessionId === this.sessionId ? this.backgroundTaskStore() : undefined),
      (err) => this.persistConfig?.onPersistError?.(err)
    );
    // Run limits (sub-agents inherit unless overridden).
    this.runLimits = resolveAgentLimits(config);

    // `thinking`, else the level a `ModelProvider.*` result carries.
    this.thinkingConfig = normalizeThinking(config, modelHelper?.thinking);

    // Structured outputs: validate early so invalid schemas fail fast at construction.
    if (config.output !== undefined && config.output !== null) {
      this.output = config.output;
      this.outputSpec = normalizeStructuredOutput(config.output);
    }

    if (config.cache !== undefined && !CACHE_OPTIONS.includes(config.cache)) {
      throw new ConfigError(
        `[Agent Accelerator] Invalid cache ${JSON.stringify(config.cache)}: expected one of ${CACHE_OPTIONS.map((v) => `"${v}"`).join(", ")}, or omit it for the provider default.`
      );
    }
    this.cache = config.cache;
    for (const [key, value] of Object.entries(config.persist?.loadLimits ?? {})) {
      if (value !== undefined && !(typeof value === "number" && value > 0)) {
        throw new ConfigError(
          `[Agent Accelerator] Invalid persist.loadLimits.${key} ${JSON.stringify(value)}: expected a positive number, or leave it out for no limit.`
        );
      }
    }
    if (config.resume !== undefined && config.resume !== "automatic" && config.resume !== "explicit") {
      throw new ConfigError(
        `[Agent Accelerator] Invalid resume ${JSON.stringify(config.resume)}: expected "automatic" (default) or "explicit".`
      );
    }
    this.resumeMode = config.resume ?? "automatic";
    if (config.runRetries !== undefined && !(Number.isInteger(config.runRetries) && config.runRetries >= 0)) {
      throw new ConfigError(
        `[Agent Accelerator] Invalid runRetries ${JSON.stringify(config.runRetries)}: expected a whole number >= 0 (default 3, 0 turns it off).`
      );
    }
    this.runRetries = config.runRetries ?? 3;

    this.serviceTier = config.serviceTier;
    this.onFailure = config.onFailure === "rollback" || config.onFailure === "keep" ? config.onFailure : "auto";
    this.forkConfig = { ...config };
    this.captureRaw = config.captureRaw;
    if (config.compactionAtPercent !== undefined && config.compactionAt !== undefined) {
      throw new ConfigError(
        "[Agent Accelerator] Invalid compaction config: set either compactionAt or compactionAtPercent, not both."
      );
    }
    this.compactionAtPercent =
      config.compactionAtPercent !== undefined
        ? checkCompactionPercent(config.compactionAtPercent, "compactionAtPercent")
        : undefined;
    this.compactionAt =
      config.compactionAt !== undefined ? parseCompactionTokens(config.compactionAt, "compactionAt") : undefined;
    this.contextWindow =
      config.contextWindow !== undefined ? checkContextWindow(config.contextWindow, "contextWindow") : undefined;
    this.hooks = resolveHooks(config.hooks);
    if (config.telemetry?.persist) persistTelemetry(this.home);
    this.googleTier = config.googleTier === "paid" || config.googleTier === "free" ? config.googleTier : undefined;
    this.callDefaults = {
      toolChoice: config.toolChoice,
      maxOutputTokens: config.maxOutputTokens,
      retry: config.retry,
      env: config.env,
      fetch: config.fetch,
    };
    this.fileAccess = config.fileAccess
      ? { ...(config.fileAccess.roots ? { roots: [...config.fileAccess.roots] } : {}) }
      : undefined;
    this.stateless = config.stateless ?? false;
    // One process per session folder: fail fast here, before anything is written (another process may use other sessions of the same home).
    this.lockSessionFolder();

    // Tools registration (unified normalization shared with dynamic pool).
    if (config.tools) {
      Object.assign(this.tools, normalizeToolMap(config.tools));
      for (const [key, def] of Object.entries(this.tools))
        if (def.imageSpend) this.tools[key] = this.countedImageTool(def.name || key, def);
    }

    if (Array.isArray(config.subagents)) {
      // An entry written as data becomes a plain Agent here, once: forks, the usage tree and the tools only ever see Agents.
      const entries = config.subagents.map((entry, position) =>
        entry instanceof Agent || (isRecord(entry) && "agent" in entry)
          ? entry
          : new Agent(buildSubAgentConfig(this, entry, position))
      );
      this.forkConfig.subagents = entries;
      this.fixedList = entries.map((entry) =>
        "agent" in entry ? { name: entry.name, worker: entry.agent } : { name: entry.name, worker: entry }
      );
      const subagentTools = buildAgentTools(entries, {
        chat: this.chat,
        lineage: () => this.runLineage(),
        workers: () => this.workers,
      });
      for (const [toolName, toolDef] of Object.entries(subagentTools)) {
        this.tools[toolName] = toolDef;
      }
    }

    const dyn = this.dynamicSubagents;
    if ((dyn?.enabled === true || dyn?.allowScheduledActions) && !this.subagentModel) {
      throw new SubAgentModelError(
        typeof this.modelStringOrSpec === "string" ? this.modelStringOrSpec : this.modelStringOrSpec?.id
      );
    }
    if (dyn?.enabled === true) {
      const subagentsTool = createSubagentsTool(this);
      this.tools[subagentsTool.name || "subagents"] = subagentsTool;
    }
    if (dyn?.allowScheduledActions) {
      // Fixed by config, so the tool set (and the prompt cache) stays stable.
      const scheduleTool = createScheduledActionsTool(this);
      this.tools[scheduleTool.name || "scheduled_actions"] = scheduleTool;
      if (!this.tools["get_datetime"]) this.tools["get_datetime"] = getDatetimeTool;
    }

    // Ambiguous tool names would only blow up mid-run, after a paid model turn: fail at construction.
    assertNoToolCollisions(this.tools);

    this.context = new AgentContext(this.getFullInstructions());
    this.registerTelemetryFolder();
    if (dyn?.allowScheduledActions) registerAgent(this);
    this.dropNamedSessionTasks();
    if (this.recoverSession() && this.resumeMode === "automatic") {
      // Synchronously, so a run() issued right after construction queues BEHIND the resumed run.
      this.resume().catch((err) => this.reportResumeFailure(err));
    }
  }

  /** The persistent sub-agent workers of this agent: `spawn`, `message`, `steer`, `wait`, `waitAll`, `close`, `list`, `turns` (see `WorkerRegistry`). */
  get workers(): WorkerRegistry {
    if (!this.workerRegistry) {
      const reg = new WorkerRegistry(this);
      reg.onCompletion((event) => {
        this.recordWorkerTimingCompletion(event);
        this.wakeController.handleWorkerCompletion(event);
        this.settleIdleWork(); // a cancelled sub-agent hands nothing back: the work it held open may be over
      });
      this.workerRegistry = reg;
    }
    return this.workerRegistry;
  }

  /** True while a background sub-agent runs or its answer has not reached the conversation. @internal */
  awaitsSubagents(): boolean {
    return (this.workerRegistry?.hasActive() ?? false) || this.toolTasks.active || this.wakeController.hasPending();
  }

  /** Cancels every background sub-agent and tool this agent has running. @internal */
  cancelSubagents(): void {
    this.toolTasks.cancel("Agent run cancelled");
    for (const worker of this.workerRegistry?.list() ?? [])
      if (worker.busy) void this.workerRegistry?.cancel(worker.id).catch(noop);
  }

  /** Waits until all background sub-agents and `background: true` tools finish; returns the sub-agents' replies. */
  async waitForSubagents(): Promise<WorkerReply[]> {
    for (;;) {
      const replies = this.workerRegistry ? await this.workerRegistry.waitAll() : [];
      if (!this.toolTasks.active) return replies;
      await this.toolTasks.wait();
    }
  }

  /** Subscribes to automatic idle wake-up streams triggered when background sub-agent work settles. Returns an unsubscribe function. */
  onWake(handler: BackgroundWakeHandler): () => void {
    this.wakeListeners.add(handler);
    return () => {
      this.wakeListeners.delete(handler);
    };
  }

  /** Waits until active runs, queued follow-ups, background sub-agents, and automatic wake turns have all settled. */
  async waitForIdle(): Promise<void> {
    for (;;) {
      await this.waitForSubagents();
      if (this.rc.current) {
        await this.rc.current.runPromise.catch(noop);
        continue;
      }
      if (this.rc.queue.length > 0 || this.wakeController.hasPending()) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        continue;
      }
      break;
    }
  }

  /** The `background: true` tool calls running now: `list()` them, or `cancel(taskId)` one (false when it is not running). A cancelled call delivers nothing. */
  get backgroundTools(): { list(): BackgroundToolCall[]; cancel(taskId: string): boolean } {
    return {
      list: () => this.toolTasks.list(),
      cancel: (taskId) => {
        const stopped = this.toolTasks.stop(taskId, "Cancelled");
        if (stopped) this.settleIdleWork(); // it hands nothing back: the work it held open may be over
        return stopped;
      },
    };
  }

  /** The scheduled actions of this agent's home: `create`, `list`, `update`, `run`, `skip`, `delete` (see `ScheduledActions`). */
  get scheduled(): ScheduledActions {
    return (this.scheduledActions ??= new ScheduledActions(this));
  }

  // The `media/` folder of this Agent's session folder (`persist.dir` only), where loading puts saved pictures; in: the loop configs, out: `ownMediaDir` or nothing.
  private ownMediaDir(): { ownMediaDir?: string } {
    const folder = this.persistConfig?.dir ? this.persistFolderFor(this.sessionId) : undefined;
    return folder ? { ownMediaDir: path.join(folder, "media") } : {};
  }

  // The folder this Agent persists to for `sessionId`: its session folder, or the folder of a single `persist.file`; undefined when it saves nothing (or the id is not usable as a folder name, so nothing is saved under it either); in: lockSessionFolder and leaveSession, out: a folder path.
  private persistFolderFor(sessionId: string): string | undefined {
    const cfg = this.persistConfig;
    if (!cfg || this.stateless) return undefined;
    if (cfg.dir) {
      try {
        return sessionDirFor(cfg.dir, sessionId);
      } catch {
        return undefined;
      }
    }
    return cfg.file ? path.dirname(path.resolve(cfg.file)) : undefined;
  }

  // Takes the one-process lock of the folder this Agent persists to; throws ConfigError when another live process holds it; in: the constructor and importSession (a new session id is a new folder), out: a `.lock` file there.
  lockSessionFolder(): void {
    const dir = this.persistFolderFor(this.sessionId);
    if (!dir) return;
    const onlyFile = !this.persistConfig?.dir && this.persistConfig?.file ? this.persistConfig.file : undefined;
    lockFolder(dir, onlyFile ? { sweepFile: onlyFile } : undefined);
  }

  /** The lineage the workers this agent starts now get: its run in progress (for a worker, the call it answers) and the run at the top of the tree; empty outside a run. @internal */
  runLineage(): { parentRunId?: string; rootRunId?: string } {
    const runId = this.workerLineage?.runId ?? this.activeMark?.id;
    return runId ? { parentRunId: runId, rootRunId: this.workerLineage?.rootRunId ?? runId } : {};
  }

  /** Lets go of a session this agent left for another one (`importSession`): the lock of its folder (and a session folder that holds nothing, as a new agent's does), so another process may open it, and its loaded workers, so the new session's own load on next use. @internal */
  leaveSession(sessionId: string): void {
    this.toolTasks.cancel("The session was left", sessionId);
    this.wakeController.cancelPending();
    this.workerRegistry?.closeLive();
    this.workerRegistry = undefined;
    const dir = this.persistFolderFor(sessionId);
    if (dir) unlockFolder(dir, { removeIfEmpty: this.persistConfig?.dir !== undefined });
  }

  /** True once `close()` was called: the agent runs nothing more. */
  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Lets go of everything this agent holds, for good: its session folder lock (and the folder when nothing was saved
   * there), its open workers, the provider state of its sessions (Google chains, routing), its telemetry folder and its
   * scheduled-action registration. A save still pending is written first and nothing is written afterwards, so a new `Agent` on
   * the same `sessionId` continues it, as after a restart. A run that is still active is aborted (`AbortError`), and
   * prompts that are still waiting are rejected the same way (the saved session keeps them). Later calls that start
   * work throw `ValidationError`. A second `close()` does nothing. Call it when an agent is done, for example after each
   * request in a server that creates one agent per request.
   */
  close(): void {
    if (this.closed) return;
    if (this.workSpan) {
      this.endWork(closeWorkTiming(this.workSpan, Date.now())); // nothing will run any more
      this.persistNow();
    }
    this.workerRegistry?.recordBeforeClose(); // while the session can still be saved
    if (this.persistScheduled) this.doPersist(); // a save still waiting for its tick is written now; the rest is on disk
    this.closed = true;
    this.toolTasks.cancel("Agent closed");
    this.wakeController.cancelPending();
    this.rc.closeAll(abortError("Agent closed"));
    this.workerRegistry?.closeLive();
    const dir = this.persistFolderFor(this.sessionId);
    if (dir) unlockFolder(dir, { removeIfEmpty: this.persistConfig?.dir !== undefined });
    unregisterSessionFolder(this.sessionId);
    clearInteractionChains(providerStateKey(this.sessionId, this.stateOwner));
    clearSessionRouting(providerStateKey(this.sessionId, this.stateOwner));
    this.named.clear(); // and the provider state of every named session
    unregisterAgent(this);
  }

  // Throws once the agent is closed; in: every call that starts work (run, stream, steer, queue, resume, importSession), out: nothing or a ValidationError.
  private assertOpen(): void {
    if (this.closed)
      throw new ValidationError("[Agent Accelerator] This agent is closed (close() was called): create a new Agent.");
  }

  /** Puts back what a saved session still had to do: the saved results of the calls its last turn left open (so they are not run again), and its waiting prompts, held until `resume()`; replaces what was there. @internal */
  restoreWaitingWork(session: Pick<PersistedAgentSession, "tools" | "pending">): void {
    const open = new Set(unfinishedToolCalls(this.context.messages).map((c) => c.id));
    this.toolRecords.splice(0, this.toolRecords.length, ...(session.tools ?? []).filter((t) => open.has(t.id)));
    const waiting = [...(session.pending?.steer ?? []), ...(session.pending?.queue ?? [])];
    this.rc.held.splice(
      0,
      this.rc.held.length,
      ...waiting.map((w) => ({
        prompt: w.prompt,
        options: w.additionalContext ? { additionalContext: w.additionalContext } : undefined,
        isStream: false,
        resolve: noop,
        reject: (err: unknown) => this.reportResumeFailure(err),
      }))
    );
  }

  // Tells the telemetry sink where this Agent's session folder is (only for a session persisted to a folder), so its events are written next to its journal; in: the constructor and importSession, out: the telemetry routing map.
  registerTelemetryFolder(): void {
    const root = this.persistConfig?.dir;
    if (!root || this.stateless) return;
    try {
      registerSessionFolder(this.sessionId, sessionDirFor(root, this.sessionId));
    } catch {
      // why: not a usable session id for a folder name, so nothing is saved under it either.
    }
  }

  // Continues the conversation saved for this agent: its history, run marks, spending, worker traces, the results of a cut-off run's finished tool calls and the prompts that were waiting (held until resume()), so an Agent opened on its session never starts empty and overwrites it; true when something should be resumed (a cut-off run or waiting prompts, folder mode only); in: the session folder of `persist.dir`, or the `persist.file`, out: context, runMarks, usage, traces, toolRecords and the held prompts.
  private recoverSession(): boolean {
    const cfg = this.persistConfig;
    if (!cfg || this.stateless) return false;
    let session: PersistedAgentSession | undefined;
    if (cfg.dir) {
      let dir: string;
      try {
        dir = sessionDirFor(cfg.dir, this.sessionId);
      } catch {
        return false; // not a usable session id for a folder name: nothing was ever saved under it
      }
      session = loadSessionDir(dir, cfg.loadLimits)?.session; // over `persist.loadLimits`: SessionLoadError, better than overwriting it
    } else if (cfg.file) {
      session = loadSessionFile(cfg.file, cfg.loadLimits) ?? undefined;
    }
    if (!session) return false;
    this.context.messages = session.messages;
    this.context.summary = session.summary ? { ...session.summary } : undefined;
    this.context.clearSummaryIfInvalid();
    this.runMarks.splice(0, this.runMarks.length, ...(session.runs ?? []));
    this.restoreUsage(session.usage, session.fixedUsage);
    if (session.subagents) this.subagentTraces = deepCloneValue(session.subagents) as Record<string, SubAgentTrace>;
    this.restoreWaitingWork(session);
    this.restoreWork();
    if (!cfg.dir) return false; // a single file keeps no tool results or waiting prompts: nothing runs by itself
    const waiting = (session.pending?.steer.length ?? 0) + (session.pending?.queue.length ?? 0);
    return (session.runs ?? []).some((r) => !r.end) || waiting > 0 || this.hasWakeTasksOnDisk();
  }

  // Puts saved spending back after a restart or import (zeros when the file has none): this agent's own totals and what its fixed workers spent; in: a loaded session's `usage` and `fixedUsage`, out: this.usageTotals and the fixed workers' copied spending.
  restoreUsage(saved: unknown, fixed?: unknown): void {
    Object.assign(this.usageTotals, readUsage(saved));
    this.clearFixed();
    this.placeFixed(readFixedUsage(fixed));
    if (this.ownsChat) this.chat?.restart(); // a restored session changes the starting point of the chat total
  }

  // Builds the per-run in-session compaction config and target (same model preserves hot KV cache); in: run/stream loop configs, out: loop compaction hook or undefined when context window is unknown.
  private buildCompactionLoopConfig(
    resolved: { provider: AgentLoopConfig["provider"]; modelId: string },
    providerOptions: ProviderRequestOptions
  ): AgentLoopConfig["compaction"] | undefined {
    const spec = getModelFromCatalog(resolved.provider.id, resolved.modelId);
    const catalogWindow = spec?.contextWindow;
    let resolvedThreshold: ResolvedCompaction;
    try {
      resolvedThreshold = this.resolveCompactionThreshold(catalogWindow);
    } catch {
      return undefined; // no context window known for this model (e.g. unregistered mock model)
    }
    const overrideModel = chosenCompactionModel();
    if (
      overrideModel &&
      overrideModel !== `${resolved.provider.id}/${resolved.modelId}` &&
      overrideModel !== resolved.modelId
    ) {
      try {
        const compResolved = resolveAgentModel(overrideModel, this.ownConnection);
        const compSpec = getModelFromCatalog(compResolved.provider.id, compResolved.modelId);
        return {
          resolved: resolvedThreshold,
          target: {
            provider: compResolved.provider,
            modelId: compResolved.modelId,
            spec: compSpec,
            options: { ...providerOptions, stateKey: undefined },
            sameModel: false,
          },
        };
      } catch {
        // fallback to main model below if override model cannot be resolved
      }
    }
    return {
      resolved: resolvedThreshold,
      target: {
        provider: resolved.provider,
        modelId: resolved.modelId,
        spec,
        options: providerOptions,
        sameModel: true,
      },
    };
  }

  /** Gets the current compaction breakpoint stored on this agent's active conversation context. */
  get summary(): PersistedAgentSession["summary"] {
    return this.context.summary;
  }

  /** Resolves the effective compaction trigger for this agent's model (Agent option → settings → setModels → 90% default). */
  resolveCompactionThreshold(catalogContextWindow?: number): ResolvedCompaction {
    const id = modelName(this.modelStringOrSpec);
    const entry = getModelCompactionConfig(id);
    const windowTokens = this.contextWindow ?? entry?.contextWindow ?? catalogContextWindow;
    const settingAt = compactionAtSetting(id);
    const settingPct = compactionPercentSetting(id);
    const compactionAt =
      this.compactionAt ??
      (this.compactionAtPercent === undefined
        ? (settingAt ?? (settingPct === undefined ? entry?.compactionAt : undefined))
        : undefined);
    const compactionAtPercent =
      this.compactionAtPercent ??
      (this.compactionAt === undefined && settingAt === undefined
        ? (settingPct ?? (entry?.compactionAt === undefined ? entry?.compactionAtPercent : undefined))
        : undefined);
    return resolveCompactionThreshold({
      model: id,
      contextWindow: windowTokens,
      compactionAt,
      compactionAtPercent,
    });
  }

  /** Current session-wide spending cap, if any. */
  get sessionBudget(): Pick<Budget, "maxCostUsd" | "maxTotalTokens"> | undefined {
    return this.chat?.limit;
  }

  /** Sets or updates the live session budget immediately for this agent and all workers sharing it. */
  setSessionBudget(limit: Pick<Budget, "maxCostUsd" | "maxTotalTokens">): void {
    const problem = checkUsageLimitConfig(limit);
    if (problem) throw new ConfigError(`[Agent Accelerator] Invalid sessionBudget: ${problem}.`);
    if (this.chat) {
      this.chat.setLimit(limit);
      return;
    }
    this.chat = new UsageLimit(limit);
    this.ownsChat = true;
    this.beginChat();
  }

  // Records one model call of THIS agent (priced per turn, with the service tier); in: the loop's onTurnUsage, out: this.usageTotals (saved by the next persist).
  private recordTurnUsage(usage: TokenUsage, spec: Parameters<typeof priceUsage>[1]): void {
    const priced = priceUsage(usage, spec, this.serviceTier ? { serviceTier: this.serviceTier } : undefined);
    if (!priced) {
      const key = modelName(this.modelStringOrSpec);
      if (!this.warnedMissingPricing.has(key)) {
        this.warnedMissingPricing.add(key);
        telemetryBus.emitWarning(
          "model.pricing_missing",
          `[Agent Accelerator] No pricing found for model "${key}"; cost cannot be calculated for this turn (tokens are still counted).`,
          { model: key, sessionId: this.sessionId }
        );
      }
    }
    addTurn(this.usageTotals, usage, priced);
    this.chat?.add((usage.inputTokens || 0) + (usage.outputTokens || 0), priced?.breakdown.totalMicroUSD ?? 0);
  }

  /** True when the run of this fixed worker with this id is already in its spending. @internal */
  hasCountedRun(id: string): boolean {
    return this.countedRuns.includes(id);
  }

  /** Remembers that a run is in this fixed worker's spending; saved together with it. @internal */
  countRun(id: string): void {
    this.countedRuns.push(id);
    if (this.countedRuns.length > MAX_COUNTED_RUNS) this.countedRuns.shift();
  }

  /** Adds the spending of one per-call copy of this agent (as a fixed worker) to what its copies spent. @internal */
  absorbUsage(other: UsageTotals): void {
    mergeUsage(this.copiedUsage, other);
  }

  /** Keeps the workers a fixed worker's per-call copy started as usage nodes under this template (the oldest past 1,000 fold into one node). @internal */
  absorbWorkers(nodes: UsageNode[]): void {
    this.copiedWorkers.push(...nodes);
    foldOldNodes(this.copiedWorkers, MAX_COPIED_WORKER_NODES);
  }

  // This agent's copy of an `imageTool`: it refuses a picture once `sessionBudget` or `budget` is spent, and registers where the call reports what it spent (the shared tool object is never changed); in: the constructor, out: this.tools.
  private countedImageTool(name: string, def: ToolDefinition): ToolDefinition {
    const model = def.imageSpend?.model ?? "unknown";
    return {
      ...def,
      execute: async (input: unknown, ctx: ToolExecutionContext) => {
        this.enforceBudget(); // throws BudgetExceededError: the model is told, and the run ends before its next turn
        reportImageCallsTo(ctx, (usage, source) => this.recordImageCall(name, model, usage, source));
        return def.execute(input, ctx);
      },
    };
  }

  // The usage node of one image tool of this agent, created empty on first use; in: recordImageCall, imageUsageNodes, placeFixed, out: the node.
  private imageNode(name: string, model: string): UsageNode {
    let node = this.imageUsage.get(name);
    if (!node) {
      node = { id: name, name, role: "image", model, status: "fixed", totals: emptyUsage(), workers: [] };
      this.imageUsage.set(name, node);
    }
    return node;
  }

  // Records one picture call of THIS agent: into its image totals and the session budget (saved by the next persist); in: the image tool's report, out: imageUsage, chat.
  private recordImageCall(name: string, model: string, usage: TokenUsage, source: ImagePriceSource | undefined): void {
    addImageCall(this.imageNode(name, model).totals, usage, source);
    const microUSD = Math.round((usage.cost?.totalCost ?? 0) * 1_000_000);
    this.chat?.add((usage.inputTokens || 0) + (usage.outputTokens || 0), microUSD);
  }

  /** What this agent's `imageTool`s spent, one usage node per tool (status "fixed", role "image"), unused tools included. @internal */
  imageUsageNodes(): UsageNode[] {
    for (const [key, def] of Object.entries(this.tools))
      if (def.imageSpend) this.imageNode(def.name || key, def.imageSpend.model);
    return [...this.imageUsage.values()];
  }

  /** Adds what one per-call copy of this agent (as a fixed worker) spent on pictures to this agent's image totals. @internal */
  absorbImageUsage(copy: Agent): void {
    for (const node of copy.imageUsageNodes())
      if (node.totals.turns > 0) mergeUsage(this.imageNode(node.id, node.model).totals, node.totals);
  }

  /** The usage nodes of the workers this agent started (none, without creating the registry, when it never started one). @internal */
  startedWorkerNodes(): UsageNode[] {
    return this.workerRegistry?.usageNodes() ?? [];
  }

  /**
   * What this agent and every worker below it spent: per agent and per worker (tokens, cache hits, thinking, exact
   * cost per turn) plus a whole-session total, with nothing counted twice. `agent` is this agent's own model calls;
   * workers (open, closed, nested, and rebuilt from disk after a restart) and fixed `subagents` workers (with the
   * workers their copies started) are listed below it. Spending of one-shot scheduled-action workers is in their run
   * files, not here.
   */
  usageReport(): UsageReport {
    return buildUsageReport(
      { id: this.sessionId, name: this.name, model: modelName(this.modelStringOrSpec), totals: this.usageTotals },
      this.workerNodes()
    );
  }

  /** Returns the recorded per-run timing traces for this conversation in chronological order. */
  timings(): RunTimingTrace[] {
    return this.runMarks.flatMap((m) => (m.timing ? [structuredClone(m.timing)] : []));
  }

  // Everything below this agent as usage nodes: the workers it started, its fixed workers (each with what lies below it), the workers its fixed workers' copies started and its image tools; in: usageReport and fixedWorkerNodes, out: UsageNode[].
  private workerNodes(): UsageNode[] {
    return [...this.workers.usageNodes(), ...this.fixedWorkerNodes(), ...this.copiedWorkers, ...this.imageUsageNodes()];
  }

  // The `subagents: [...]` template matching `name` for recovering interrupted fixed background workers; in: workers.ts, out: Agent or undefined.
  fixedWorker(name: string): Agent | undefined {
    return this.fixedList.find((e) => e.name === name)?.worker;
  }

  // Raw text of waiting prompts still held in `rc.held` before `resume()` releases them; in: workers.ts crash recovery, out: string[].
  pendingHeldPrompts(): string[] {
    return this.rc.held.map((h) => (typeof h.prompt === "string" ? h.prompt : ""));
  }

  // The `subagents: [...]` workers with the name each is listed under; in: the constructor (entries written as data are already Agents), out: fixedWorkerNodes, fixedUsageNodes and placeFixed.
  private fixedEntries(): Array<{ name: string; worker: Agent }> {
    return this.fixedList;
  }

  // The `subagents: [...]` workers as usage nodes (their per-call copies' spending is added to them, and the workers those copies started hang below them), plus saved ones that no longer exist; in: the constructor config, out: workerNodes.
  private fixedWorkerNodes(): UsageNode[] {
    const nodes: UsageNode[] = this.fixedEntries().map(({ name, worker }) => {
      const totals = emptyUsage();
      mergeUsage(totals, worker.usageTotals);
      mergeUsage(totals, worker.copiedUsage);
      return {
        id: name,
        name,
        model: modelName(worker.modelStringOrSpec),
        status: "fixed",
        totals,
        workers: worker.workerNodes(),
      };
    });
    return [...nodes, ...this.orphanFixed];
  }

  // What the copies of this agent's fixed workers and its image tools spent, as the tree the session saves (a node with nothing to save is left out); in: `fixedUsage`, out: the snapshot and the `fixed` journal record.
  private fixedUsageNodes(): UsageNode[] {
    const nodes: UsageNode[] = [];
    for (const { name, worker } of this.fixedEntries()) {
      const below = [...worker.copiedWorkers, ...worker.fixedUsageNodes()];
      if (worker.copiedUsage.turns === 0 && below.length === 0) continue;
      nodes.push({
        id: name,
        name,
        model: modelName(worker.modelStringOrSpec),
        status: "fixed",
        totals: worker.copiedUsage,
        workers: below,
        ...(worker.countedRuns.length > 0 ? { runs: [...worker.countedRuns] } : {}),
      });
    }
    const pictures = this.imageUsageNodes().filter((node) => node.totals.turns > 0);
    return [...nodes, ...pictures, ...this.orphanFixed];
  }

  // Forgets what the copies of this agent's fixed workers spent, all the way down; in: restoreUsage, out: empty copied spending.
  private clearFixed(): void {
    this.orphanFixed.length = 0;
    this.imageUsage.clear();
    for (const { worker } of this.fixedEntries()) {
      Object.assign(worker.copiedUsage, emptyUsage());
      worker.copiedWorkers.length = 0;
      worker.countedRuns.length = 0;
      worker.clearFixed();
    }
  }

  // Puts a saved fixed-worker tree back: an image node goes to this agent's image tool of the same name, any other node to the fixed worker of the same name, and one with neither is kept as it is; in: restoreUsage, out: copied spending, workers and image totals.
  private placeFixed(nodes: UsageNode[]): void {
    const entries = this.fixedEntries();
    const pictureTools = new Set(this.imageUsageNodes().map((node) => node.id));
    for (const node of nodes) {
      if (node.role === "image" && pictureTools.has(node.id)) {
        Object.assign(this.imageNode(node.id, node.model).totals, node.totals); // an image tool of this agent: its saved spending
        continue;
      }
      const found = entries.find((e) => e.name === node.id);
      if (!found) {
        this.orphanFixed.push(node);
        continue;
      }
      Object.assign(found.worker.copiedUsage, node.totals);
      found.worker.countedRuns.push(...(node.runs ?? []));
      found.worker.copiedWorkers.push(...node.workers.filter((w) => w.status !== "fixed"));
      found.worker.placeFixed(node.workers.filter((w) => w.status === "fixed"));
    }
  }

  // Says on the telemetry bus that resuming (or a prompt that was waiting) failed; in: a rejected resume, out: telemetryBus.
  private reportResumeFailure(err: unknown): void {
    telemetryBus.emitWarning(
      "agent.resume_failed",
      `[Agent Accelerator] Resuming session ${this.sessionId} failed: ${err instanceof Error ? err.message : String(err)}`,
      { sessionId: this.sessionId }
    );
  }

  /**
   * What `resume()` would continue, in the order it runs them: the runs that a crash cut off (they began, never ended
   * and are not running now), oldest first, then the prompts that were waiting when the process stopped
   * (`waiting: true`). Needs `persist: { dir }` and the same `sessionId` as before the restart.
   */
  interrupted(): InterruptedRun[] {
    const calls = unfinishedToolCalls(this.context.messages).map((c) => c.name);
    const runs: InterruptedRun[] = this.runMarks
      .filter((m) => !m.end && m !== this.activeMark)
      .map((m) => ({
        runId: m.id,
        startedAt: m.at,
        prompt: previewPrompt((this.context.messages[m.i]?.content ?? "") as string | ContentPart[]),
        pendingToolCalls: calls,
      }));
    const waiting = this.rc.held.map((q) => ({
      runId: "",
      startedAt: 0,
      prompt: previewPrompt(q.prompt),
      pendingToolCalls: [],
      waiting: true,
    }));
    return [...runs, ...waiting];
  }

  /**
   * Continues the run a crash cut off, without a new prompt: tool calls that already have a saved result are NOT run
   * again (only calls with no result are), then the model carries on from the saved conversation, and prompts that
   * were waiting run afterwards (until then they wait, even behind a new `run()`). Resolves to that run's response, or
   * `undefined` when nothing was cut off. Returns the same promise while a resume is in flight. With
   * `resume: "automatic"` (default) the constructor already did this.
   */
  resume(): Promise<AgentResponse | undefined> {
    this.assertOpen();
    if (this.resuming) return this.resuming;
    if (this.rc.current)
      throw new ValidationError("[Agent Accelerator] resume() needs an idle agent: a run is already active.");
    this.rc.releaseHeld();
    const mark = this.runMarks.filter((m) => !m.end && m !== this.activeMark).pop();
    const last = this.context.messages[this.context.messages.length - 1];
    const nothingOpen = unfinishedToolCalls(this.context.messages).length === 0;
    if (!mark || (nothingOpen && (last?.role === "assistant" || endsWithStop(this.context.messages)))) {
      // The answer was complete (or a tool had ended the run); only the note that it ended was lost.
      if (mark) this.endRun(mark, endsWithStop(this.context.messages) ? "stopped" : "done");
      this.recoverBackgroundWork(); // before the pump: an agent with nothing queued would look idle, and end the work its saved sub-agents still hold open
      this.rc.pumpQueue();
      return Promise.resolve(undefined);
    }
    telemetryBus.emit({
      code: "agent.resumed",
      message: `[Agent Accelerator] resuming run ${mark.id} of session ${this.sessionId}`,
      data: {
        sessionId: this.sessionId,
        runId: mark.id,
        pendingToolCalls: unfinishedToolCalls(this.context.messages).map((c) => c.name),
      },
    });
    const run = this.startNonStreamingRun("", undefined, mark);
    this.recoverBackgroundWork();
    const clear = (): void => {
      if (this.resuming === run) this.resuming = undefined;
    };
    this.resuming = run;
    run.then(clear, clear);
    return run;
  }

  // The finished tool calls of one run as results the loop can reuse; in: that run's records (default: the saved list of the Agent's own session), out: loopConfig.resume.stored.
  private storedToolResults(records: readonly SessionToolRecord[] = this.toolRecords): Map<string, ToolResultRecord> {
    return new Map(
      records.map((t) => [
        t.id,
        {
          id: t.id,
          name: t.name,
          result: t.result,
          ...(t.isError ? { isError: true } : {}),
          ...(t.stopped ? { stopped: true } : {}),
          ...(t.parts && t.parts.length > 0 ? { parts: t.parts } : {}),
        } as ToolResultRecord,
      ])
    );
  }

  // Records one finished turn's timing trace on the active run mark and schedules persistence; in: the loop's onTurnTiming, out: mark.timing + journal.
  private recordTurnTiming(mark: SessionRunMark | undefined, turn: TurnTimingTrace): void {
    if (!mark) return;
    const existing = mark.timing?.turns ?? [];
    const turns = existing.some((t) => t.turn === turn.turn)
      ? existing.map((t) => (t.turn === turn.turn ? turn : t))
      : [...existing, turn];
    mark.timing = summarizeRunTiming(turns, {
      runId: mark.id,
      sessionId: this.sessionId,
      startedAt: mark.timing?.startedAt ?? mark.at,
      endedAt: Math.max(mark.timing?.endedAt ?? mark.at, turn.endedAt),
      durationMs: Math.max(mark.timing?.durationMs ?? 0, turn.endedAt - (mark.timing?.startedAt ?? mark.at)),
      ...(mark.timing?.setupMs !== undefined ? { setupMs: mark.timing.setupMs } : {}),
      ...(mark.timing?.work ? { work: mark.timing.work } : {}),
    });
    this.persistNow();
  }

  // Updates the launching run mark's matching `SubagentTimingRef` when a background worker settles and persists the updated trace; in: workers.onCompletion, out: updated mark.timing + disk.
  private recordWorkerTimingCompletion(event: WorkerCompletionEvent): void {
    const timing = event.record?.timing ?? event.reply.metadata.timing;
    const status: SubagentTimingRef["status"] = event.cancelled
      ? "cancelled"
      : event.reply.error
        ? "failed"
        : "completed";
    const durationMs = roundDurationMs(timing?.durationMs ?? event.reply.metadata.durationMs);
    const endedAt = timing?.endedAt ?? event.record?.finishedAt ?? Date.now();
    const thinkingMs = timing ? roundDurationMs(timing.totalThinkingMs) : undefined;
    const outputMs = timing ? roundDurationMs(timing.totalOutputMs) : undefined;
    const toolsMs = timing ? roundDurationMs(timing.totalToolsMs) : undefined;

    for (let i = this.runMarks.length - 1; i >= 0; i--) {
      const mark = this.runMarks[i];
      const runTiming = mark?.timing;
      if (!mark || !runTiming) continue;
      let matched = false;
      const updatedTurns = runTiming.turns.map((turn) => {
        if (!turn.subagents.some((s) => s.taskId === event.taskId)) return turn;
        matched = true;
        return {
          ...turn,
          subagents: turn.subagents.map((s) =>
            s.taskId !== event.taskId
              ? s
              : {
                  ...s,
                  endedAt,
                  durationMs,
                  ...(thinkingMs !== undefined ? { thinkingMs } : {}),
                  ...(outputMs !== undefined ? { outputMs } : {}),
                  ...(toolsMs !== undefined ? { toolsMs } : {}),
                  status,
                }
          ),
        };
      });
      if (!matched) continue;
      mark.timing = summarizeRunTiming(updatedTurns, {
        runId: runTiming.runId ?? mark.id,
        sessionId: runTiming.sessionId ?? this.sessionId,
        startedAt: runTiming.startedAt,
        endedAt: runTiming.endedAt,
        durationMs: runTiming.durationMs,
        ...(runTiming.setupMs !== undefined ? { setupMs: runTiming.setupMs } : {}),
        ...(runTiming.work ? { work: runTiming.work } : {}),
      });
      this.persistNow();
      return;
    }
  }

  // Closes a run's mark with how it ended and saves that at once (not on the next tick), so the disk is up to date when `await run()` returns; in: the run's promise handlers, out: runMarks + journal.
  private endRun(mark: SessionRunMark | undefined, status: SessionRunEnd, timing?: RunTimingTrace): void {
    if (!mark) return;
    if (!mark.end) mark.end = status;
    if (timing) {
      const settledByTask = new Map<string, SubagentTimingRef>();
      for (const t of mark.timing?.turns ?? []) {
        for (const s of t.subagents) {
          if (s.taskId && s.status !== "running") settledByTask.set(s.taskId, s);
        }
      }
      if (settledByTask.size === 0) {
        mark.timing = timing;
      } else {
        const mergedTurns = timing.turns.map((t) => ({
          ...t,
          subagents: t.subagents.map((s) =>
            s.taskId && s.status === "running" ? (settledByTask.get(s.taskId) ?? s) : s
          ),
        }));
        mark.timing = summarizeRunTiming(mergedTurns, {
          runId: timing.runId ?? mark.id,
          sessionId: timing.sessionId ?? this.sessionId,
          startedAt: timing.startedAt,
          endedAt: timing.endedAt,
          durationMs: timing.durationMs,
          ...(timing.setupMs !== undefined ? { setupMs: timing.setupMs } : {}),
          ...(timing.work ? { work: timing.work } : {}),
        });
      }
    }
    if (timing) this.commitWork(mark, mark.timing ?? timing);
    if (this.activeMark === mark) this.activeMark = undefined;
    this.doPersist();
  }

  // Remembers a finished tool call in its run's records and saves at once (synchronously): the Agent's own session is on disk before anything else can happen, a named session's records are never saved; in: the executor's per-call callback and the run's records, out: records + journal.
  private recordTool(result: ToolResultRecord, records: SessionToolRecord[]): void {
    records.push({
      id: result.id,
      name: result.name,
      result: isSubagentResult(result.result) ? result.result.xml : result.result,
      ...(result.isError ? { isError: true } : {}),
      ...(result.stopped ? { stopped: true } : {}),
      ...(result.parts && result.parts.length > 0 ? { parts: result.parts } : {}),
    });
    this.doPersist();
  }

  // Builds the system prompt: the developer's instructions plus, when thinking is on, the fixed Reasoning Directive; in: this.instructions + thinkingConfig, out: every AgentContext.systemPrompt.
  getFullInstructions(): string | undefined {
    const base = this.instructions || "";
    let out = base;
    const isThinkingEnabled =
      this.thinkingConfig?.enabled !== false && this.thinkingConfig?.level && this.thinkingConfig?.level !== "none";
    const guidance = this.prompts.reasoningDirective;
    if (isThinkingEnabled && !out.includes(guidance)) {
      out = out ? `${out}\n\n${guidance}` : guidance;
    }
    return out || undefined;
  }

  /**
   * Starts a fresh conversation: clears messages, signatures, run marks and the run's saved tool results, cancels the
   * sub-agents this conversation has running and drops their results, and saves at once. Keeps config, spending totals
   * and open workers. Throws a `ValidationError` while a run of this conversation is active.
   */
  reset(): void {
    const sid = this.sessionId;
    if (this.rc.current?.sessionId === sid)
      throw new ValidationError(
        "[Agent Accelerator] reset() during a run would break it: wait for it (waitForIdle()) or interrupt() it first."
      );
    this.dropBackgroundWork();
    this.context.messages = [];
    this.context.thoughtSignatures = [];
    this.context.summary = undefined;
    this.context.lastInputTokens = undefined;
    this.context.systemPrompt = this.getFullInstructions();
    this.runMarks.length = 0;
    this.restoreWork();
    this.toolRecords.length = 0; // a cleared conversation has no run to resume, so its finished tool results go too
    this.activeMark = undefined;
    // Reset also drops session-scoped provider chaining/routing.
    try {
      clearInteractionChains(providerStateKey(sid, this.stateOwner));
    } catch {
      // why: clearing provider state is best effort; what is left expires by itself.
    }
    try {
      clearSessionRouting(providerStateKey(sid, this.stateOwner));
    } catch {
      // why: clearing provider state is best effort; what is left expires by itself.
    }
    this.flushPersist(); // a restart must not bring the old conversation back
  }

  // Ends what the cleared conversation still had going: its running sub-agents are cancelled and their results, waiting or saved, are dropped; in: reset, out: cancelled tasks and task records.
  private dropBackgroundWork(): void {
    this.workerRegistry?.cancelSession(undefined);
    this.toolTasks.cancel("The conversation was reset", this.sessionId);
    this.wakeController.dropSession(this.sessionId);
    const store = this.backgroundTaskStore();
    if (!store) return;
    for (const record of [...store.listUndelivered(), ...store.listActive()]) {
      if (!this.isOwnTask(record)) continue;
      try {
        store.markCancelled(record.id, { error: "the conversation was reset" });
      } catch {
        // why: a task that settled this instant keeps its own ending; the reset itself must not fail.
      }
    }
  }

  /**
   * Returns a named session handle. `session()` creates an isolated
   * `AgentContext` bound to `id` (separate histories per id); `agent.run`
   * with `{ sessionId }` selects/creates the same entry. Sessions are
   * ephemeral in-memory (LRU 100 + 1h TTL). `agent.run`/`stream` without a
   * `sessionId` remain sugar over the default session for compat.
   */
  session(id?: string): { id: string; context: AgentContext; runController: AbortController | null } {
    const sid = id || this.sessionId;
    const ctx = this.getSessionContext(sid);
    return { id: sid, context: ctx, runController: null };
  }

  /** Drops one named session. No-op for unknown ids. */
  disposeSession(id: string): void {
    unregisterSessionFolder(id);
    this.named.dispose(id);
  }

  /** Drops all named sessions except the default context. */
  clearSessions(): void {
    this.named.clear();
  }

  // Resolves the context for a `sessionId` run (default session = `this.context`); in: the run starters and session(), out: an AgentContext.
  private getSessionContext(sessionId?: string): AgentContext {
    return this.named.contextFor(sessionId);
  }

  /** Rejects + drops all queued follow-ups, and the prompts that were waiting before a restart. Returns the cleared count. */
  clearQueue(): number {
    const n = this.rc.held.length + this.rc.queue.length;
    if (n === 0) return 0;
    const err = abortError("Queue cleared");
    const pending = [...this.rc.held.splice(0), ...this.rc.queue.splice(0)];
    for (const entry of pending) {
      try {
        entry.reject(err);
      } catch {
        // why: a promise or stream that has already settled cannot be settled twice, and that is fine.
      }
      try {
        entry.deferredStream?.fail(err instanceof Error ? err : new Error(String(err)));
      } catch {
        // why: a promise or stream that has already settled cannot be settled twice, and that is fine.
      }
    }
    this.persistNow();
    return n;
  }

  /**
   * True while a `run()`/`stream()` turn is active on this agent.
   * Use with `steer()` (current-turn redirect) vs `queue()` (next-turn follow-up).
   */
  get isBusy(): boolean {
    return this.rc.current !== null;
  }

  /** Number of queued follow-up requests waiting for the active run to finish, or (from before a restart) for `resume()`. */
  get pendingCount(): number {
    return this.rc.held.length + this.rc.queue.length;
  }

  /** Number of your steer messages buffered for injection into the active turn (sub-agent results waiting there are not counted). */
  get steerPendingCount(): number {
    return this.rc.current?.steerInbox.filter((entry) => !entry.result).length ?? 0;
  }

  /** Effective mid-session policy (`steer` | `queue` | `auto`). */
  get midSessionMode(): "steer" | "queue" | "auto" {
    return this.midSessionConfig.whenBusy;
  }

  // Runs `make` once per `requestId`: a repeated id returns the first call's promise (a different prompt under the same id warns on the bus); a call that fails or is aborted is forgotten so a retry can run; in: run/steer/queue with `options.requestId`, out: the shared promise.
  private submitOnce(
    id: unknown,
    prompt: string | ContentPart[],
    make: () => Promise<AgentResponse>
  ): Promise<AgentResponse> {
    if (typeof id !== "string" || id.length < 1 || id.length > 200)
      throw new ValidationError("[Agent Accelerator] requestId must be a string of 1 to 200 characters.");
    const preview = previewPrompt(prompt);
    const hit = this.submissions.get(id);
    if (hit) {
      telemetryBus.emit({
        code: "agent.duplicate_request",
        message: `[Agent Accelerator] requestId "${id}" was already submitted: its result is returned and nothing runs again.`,
        data: { requestId: id, sessionId: this.sessionId },
      });
      if (hit.prompt !== preview)
        telemetryBus.emitWarning(
          "agent.request_id_reused",
          `[Agent Accelerator] requestId "${id}" came again with a different prompt; the first submission's result is returned.`,
          { requestId: id, sessionId: this.sessionId }
        );
      return hit.promise;
    }
    const promise = make();
    this.submissions.set(id, { promise, prompt: preview });
    while (this.submissions.size > 1000) this.submissions.delete(this.submissions.keys().next().value as string);
    promise.catch(() => {
      if (this.submissions.get(id)?.promise === promise) this.submissions.delete(id);
    });
    return promise;
  }

  // Throws synchronously on an empty content-part array so run() and stream() fail at the same moment; in: any prompt entry point, out: nothing.
  private assertPromptValid(prompt: string | ContentPart[]): void {
    if (Array.isArray(prompt) && prompt.length === 0) {
      throw new ValidationError(
        "[Agent Accelerator] Prompt cannot be empty: pass a non-empty string or at least one content part."
      );
    }
  }

  /**
   * Stops the active run now (STOP.) and, given a message, starts it next (STOP. Do this instead). The provider
   * request is aborted (connection closed, so the provider stops generating where it can), the stream is cancelled, and
   * running tools and workers get the abort signal; the interrupted run rejects with `AbortError` and keeps its partial
   * history. `interrupt()` and `interrupt(error)` only stop (no-op when idle) and return nothing. `interrupt(message)`
   * also runs `message` as the next run, ahead of queued follow-ups, in every `midSession` mode, and resolves with that
   * run's response; when idle it simply runs the message. For a stream use `stream(message, { enqueue: "interrupt" })`.
   */
  interrupt(reason?: Error): void;
  interrupt(message: string | ContentPart[], options?: AgentRunOptions): Promise<AgentResponse>;
  interrupt(arg?: Error | string | ContentPart[], options?: AgentRunOptions): void | Promise<AgentResponse> {
    if (typeof arg === "string" || Array.isArray(arg)) {
      if (options?.stream === true) {
        throw new ValidationError(
          '[Agent Accelerator] interrupt(message) is non-streaming. Use stream(prompt, { enqueue: "interrupt" }) for a streaming interrupt.'
        );
      }
      return this.run(arg, { ...options, enqueue: "interrupt" });
    }
    this.rc.abortActive(arg instanceof Error ? arg : undefined);
  }

  /**
   * Steers the active turn (While you're doing that, change direction).
   * The current provider/tool work finishes first, then `prompt` is injected
   * as a user message into the SAME run — same `AgentResponse`, same
   * `maxTurns` budget. Resolves to the active run's final response.
   * When idle, behaves like `run(prompt, options)`.
   * Throws when the developer enforces `midSession: { whenBusy: "queue" }`.
   * Note: `options` only honors `additionalContext` mid-turn (thinking level,
   * session, and streaming callbacks stay with the active run). For a
   * streaming follow-up use `stream(prompt, { enqueue: "steer" })`.
   */
  steer(prompt: string | ContentPart[], options?: AgentRunOptions): Promise<AgentResponse> {
    this.assertOpen();
    this.assertPromptValid(prompt);
    if (options?.stream === true) {
      throw new ValidationError(
        '[Agent Accelerator] steer() is non-streaming. Use stream(prompt, { enqueue: "steer" }) for a streaming steer.'
      );
    }
    if (this.midSessionConfig.whenBusy === "queue") {
      throw new ConfigError(
        '[Agent Accelerator] steer() is disabled by midSession.whenBusy "queue". Use queue() or set whenBusy to "auto"/"steer".'
      );
    }
    if (options?.requestId !== undefined)
      return this.submitOnce(options.requestId, prompt, () => this.steer(prompt, { ...options, requestId: undefined }));
    const active = this.rc.current;
    if (!active) return this.run(prompt, options) as Promise<AgentResponse>;
    const session = options?.sessionId || this.sessionId;
    if (session !== active.sessionId) {
      throw new ValidationError(
        `[Agent Accelerator] steer() adds to the running conversation (session "${active.sessionId}"), but this prompt is for session "${session}". Use run() or queue() for another session: it then runs after the active run.`
      );
    }
    return this.rc.steerInto(active, prompt, options);
  }

  /**
   * Queues a follow-up for the next turn (When you're done, do this next).
   * The active run finishes completely first; this prompt then starts a new
   * run with its own turn budget and `AgentResponse`. Resolves to that next
   * turn's response. When idle, behaves like `run(prompt, options)`.
   * Throws when the developer enforces `midSession: { whenBusy: "steer" }` or
   * when `maxQueued` is exceeded. For a streaming follow-up use
   * `stream(prompt, { enqueue: "queue" })`.
   */
  queue(prompt: string | ContentPart[], options?: AgentRunOptions): Promise<AgentResponse> {
    this.assertOpen();
    this.assertPromptValid(prompt);
    if (options?.stream === true) {
      throw new ValidationError(
        '[Agent Accelerator] queue() is non-streaming. Use stream(prompt, { enqueue: "queue" }) for a streaming follow-up.'
      );
    }
    if (this.midSessionConfig.whenBusy === "steer") {
      throw new ConfigError(
        '[Agent Accelerator] queue() is disabled by midSession.whenBusy "steer". Use steer() or set whenBusy to "auto"/"queue".'
      );
    }
    if (options?.requestId !== undefined)
      return this.submitOnce(options.requestId, prompt, () => this.queue(prompt, { ...options, requestId: undefined }));
    if (!this.rc.current) return this.run(prompt, options) as Promise<AgentResponse>;
    return this.enqueueFollowUp(prompt, options);
  }

  // Throws when `midSession.whenBusy` forbids the requested enqueue kind; in: run() and stream() while busy, out: nothing or a ConfigError.
  private assertEnqueueAllowed(requested: AgentRunOptions["enqueue"]): void {
    const enforced = this.midSessionConfig.whenBusy;
    if (
      requested &&
      requested !== "interrupt" &&
      (enforced === "steer" || enforced === "queue") &&
      requested !== enforced
    ) {
      throw new ConfigError(
        `[Agent Accelerator] enqueue "${requested}" is disabled by midSession.whenBusy "${enforced}". Use ${enforced}() or set whenBusy to "auto"/"${requested}".`
      );
    }
  }

  // True when a call is for the session of the active run (its `sessionId`, else the agent's); in: run() and stream() while busy, out: whether a steer may join the running conversation.
  private isActiveSession(options: AgentRunOptions | undefined): boolean {
    return (options?.sessionId || this.sessionId) === this.rc.current?.sessionId;
  }

  // Throws when the follow-up queue is at `midSession.maxQueued`; in: every queueing path except interrupt, out: nothing or a ValidationError.
  private assertQueueRoom(): void {
    const max = this.midSessionConfig.maxQueued ?? 20;
    if (this.rc.queue.length >= max) {
      throw new ValidationError(
        `[Agent Accelerator] Queue is full (${this.rc.queue.length}/${max}). Wait for the active run to finish or increase midSession.maxQueued.`
      );
    }
  }

  // Tells the active stream (if any) that a follow-up was queued; in: queue paths, out: a `queued` event with the new length.
  private announceQueued(prompt: string | ContentPart[], queueLength: number): void {
    try {
      this.rc.current?.outerStream?.push({ type: "queued", queuedPrompt: previewPrompt(prompt), queueLength });
    } catch {
      // why: a promise or stream that has already settled cannot be settled twice, and that is fine.
    }
  }

  // Adds a non-streaming follow-up to the waiting queue after the room check, saves it and announces it; in: queue() and run() while busy, out: the promise of that later run.
  private enqueueFollowUp(prompt: string | ContentPart[], options?: AgentRunOptions): Promise<AgentResponse> {
    this.assertQueueRoom();
    return new Promise<AgentResponse>((resolve, reject) => {
      this.rc.queue.push({ prompt, options, isStream: false, resolve, reject });
      this.persistNow();
      this.announceQueued(prompt, this.rc.queue.length);
    });
  }

  // Removes the abort listener a run's merged signal fallback installed; in: a settled run's controller, out: nothing.
  private cleanupMerge(runController: AbortController): void {
    try {
      const dispose = mergeDisposers.get(runController);
      if (dispose) {
        try {
          dispose();
        } catch {
          // why: cancelling or releasing something that is already closed is harmless.
        }
        mergeDisposers.delete(runController);
      }
    } catch {
      // why: cancelling or releasing something that is already closed is harmless.
    }
  }

  // Joins the caller's AbortSignal with the run's own controller (AbortSignal.any, else a manual forward) so both stop the run; in: AgentRunOptions.signal + the run controller, out: the signal handed to the loop.
  private mergeUserSignal(userSignal?: AbortSignal, runController?: AbortController): AbortSignal | undefined {
    if (!runController) return userSignal;
    if (!userSignal) return runController.signal;
    if (userSignal.aborted) {
      try {
        runController.abort(userSignal.reason);
      } catch {
        try {
          runController.abort();
        } catch {
          // why: cancelling or releasing something that is already closed is harmless.
        }
      }
      return runController.signal;
    }
    // Prefer AbortSignal.any (no expando, no listener leak).
    try {
      const anyFn = AbortSignal.any;
      if (typeof anyFn === "function") {
        return anyFn.call(AbortSignal, [userSignal, runController.signal]);
      }
    } catch {
      // why: `AbortSignal.any` is missing in older runtimes, so the manual merge below is used.
    }
    // Fallback: manual forward without expando (disposer in WeakMap).
    const forward = () => {
      try {
        runController.abort(userSignal.reason);
      } catch {
        try {
          runController.abort();
        } catch {
          // why: cancelling or releasing something that is already closed is harmless.
        }
      }
    };
    try {
      userSignal.addEventListener("abort", forward, { once: true });
    } catch {
      // why: cancelling or releasing something that is already closed is harmless.
    }
    try {
      mergeDisposers.set(runController, () => {
        try {
          userSignal.removeEventListener("abort", forward);
        } catch {
          // why: cancelling or releasing something that is already closed is harmless.
        }
      });
    } catch {
      // why: cancelling or releasing something that is already closed is harmless.
    }
    return runController.signal;
  }

  /**
   * Config a spawned dynamic worker must inherit so it is never less
   * constrained than its parent (run limits, retry policy, credentials/env,
   * fetch, Google tier, file-access policy).
   * @internal
   */
  inheritableConfig(): Partial<AgentConfig> {
    const d = this.callDefaults;
    return {
      limits: { ...this.runLimits },
      ...(this.forkConfig.prompts ? { prompts: { ...this.forkConfig.prompts } } : {}),
      ...(this.hooks ? { hooks: this.hooks } : {}), // a worker is never less constrained than its parent: an approval gate holds for it too
      ...(d.retry ? { retry: d.retry } : {}),
      ...(d.env ? { env: d.env } : {}),
      ...(d.fetch ? { fetch: d.fetch } : {}),
      ...(this.googleTier ? { googleTier: this.googleTier } : {}),
      ...(this.fileAccess ? { fileAccess: this.fileAccess } : {}),
      ...(this.captureRaw !== undefined ? { captureRaw: this.captureRaw } : {}),
    };
  }

  /**
   * Isolated copy of this agent for ONE delegated call. An `Agent` runs one
   * thing at a time, so delegation tools fork per call: parallel calls run in
   * separate copies with their own context and session id. Persists under
   * `persist.dir` when provided, otherwise stateless.
   * @internal
   */
  fork(
    sessionId: string,
    parentSessionId?: string,
    persist?: { dir?: string; loadLimits?: NonNullable<AgentConfig["persist"]>["loadLimits"] }
  ): Agent {
    // A fork is a short-lived worker copy: it must not schedule, nor replace the
    // real agent in the scheduler's registry.
    const dyn = this.forkConfig.dynamicSubagents;
    const copy = new Agent({
      ...this.forkConfig,
      sessionId,
      stateless: !persist?.dir,
      persist: persist?.dir
        ? { dir: persist.dir, ...(persist.loadLimits ? { loadLimits: persist.loadLimits } : {}) }
        : undefined,
      ...(persist?.dir ? { resume: "explicit" as const } : {}),
      ...(dyn?.allowScheduledActions ? { dynamicSubagents: { ...dyn, allowScheduledActions: false } } : {}),
    });
    if (parentSessionId) copy.parentSessionId = parentSessionId;
    return copy;
  }

  /**
   * The part of this agent that an agent may edit, as plain JSON: `{ model, instructions, tools }` (`model` is the
   * `provider/model` string, never a key; `tools` are the names of the tools you passed in `tools`). Store it, show it
   * to the model, and rebuild with {@link Agent.fromConfig}.
   */
  toConfig(): Required<EditableAgentConfig> {
    return toEditableConfig(this.modelStringOrSpec, this.instructions, this.forkConfig.tools);
  }

  /**
   * Builds an Agent from your full `base` config with an agent's edits applied. Only `model`, `instructions` and
   * `tools` of `editable` count (other keys are ignored with a `config.not_editable` warning); `tools` are names picked
   * from `base.tools` (a key or a tool's `name`), an unknown name throws; the model must be on the program's list (`setModels`).
   * Limits always come from `base`; its key, base URL and headers only when the new model names the same provider.
   */
  static fromConfig(editable: EditableAgentConfig, base: AgentConfig): Agent {
    return new Agent(applyEditable(editable, base));
  }

  /** Checks the chat cap for work a sub-agent is about to do, taking the saved total first when nothing has run yet. @internal */
  checkChatCap(): void {
    this.beginChat();
    this.chat?.check();
  }

  // Takes the chat total's starting point (what the saved sessions of this agent and its workers already spent) once, before the first turn of the chat's root agent; in: the run starters, out: this.chat.
  private beginChat(): void {
    if (!this.ownsChat) return;
    this.chat?.begin(() => {
      // A persisted chat starts from its saved sessions (this agent's and every worker's); a memory-only one from what it holds now.
      const root = this.persistConfig?.dir;
      if (root && !this.stateless) {
        try {
          const saved = savedSpend(sessionDirFor(root, this.sessionId));
          return { tokens: saved.inputTokens + saved.outputTokens, microUSD: saved.costMicroUSD.total };
        } catch {
          // not a usable session folder name: nothing was saved there
        }
      }
      const total = this.usageReport().total;
      return { tokens: total.tokens.total, microUSD: Math.round((total.cost.totalUsd ?? 0) * 1_000_000) };
    });
  }

  // Initializes the session budget starting point before a run begins.
  private resetBudgetState(): void {
    this.beginChat();
  }

  /** Loop hook: throw `BudgetExceededError` once `sessionBudget` is reached, stopping active session workers immediately. */
  private enforceBudget(_usage?: TokenUsage): void {
    if (!this.chat) return;
    try {
      this.chat.check();
    } catch (err) {
      // Stop any running background workers in this session immediately so nothing keeps spending past the cap.
      this.cancelSubagents();
      throw err;
    }
  }

  // The settings `buildProviderOptions` reads, as one object; in: both run starters, out: options.ts.
  private optionSource(): ProviderOptionSource {
    return {
      apiKey: this.apiKey,
      baseUrl: this.baseUrl,
      customHeaders: this.customHeaders,
      thinkingConfig: this.thinkingConfig,
      cache: this.cache,
      serviceTier: this.serviceTier,
      sessionId: this.sessionId,
      stateOwner: this.stateOwner,
      outputSpec: this.outputSpec,
      prompts: this.prompts,
      googleTier: this.googleTier,
      callDefaults: this.callDefaults,
    };
  }

  // Runs one non-streaming run as a task: catalog refresh, model resolve, prompt/mark (or a resumed mark), loop with `runRetries` backoff, trace merge, run ending recorded; in: run()/queue/resume(), out: the AgentResponse promise.
  private startNonStreamingRun(
    prompt: string | ContentPart[],
    options?: AgentRunOptions,
    resumeMark?: SessionRunMark
  ): Promise<AgentResponse> {
    this.resetBudgetState();
    let mark: SessionRunMark | undefined;
    const runController = new AbortController();
    const steerInbox: SteerEntry[] = [];
    const mergedSignal = this.mergeUserSignal(options?.signal, runController);
    const runOptions: AgentRunOptions = { ...options, signal: mergedSignal };
    // Route to the named session context (default = this.context).
    const targetContext = this.getSessionContext(runOptions?.sessionId || this.sessionId);
    // Finished tool calls: the saved list for the Agent's own session, a private one for a named session, so sessions never see each other's results.
    const toolRecords: SessionToolRecord[] = targetContext === this.context ? this.toolRecords : [];
    const task = (async (): Promise<AgentResponse> => {
      await ensureModelCatalogFresh();
      const resolved = resolveAgentModel(this.modelStringOrSpec, this.ownConnection);
      const effectiveLevel = levelOfThinking(runOptions.thinking) || this.thinkingConfig?.level;
      if (effectiveLevel) {
        validateModelThinking(resolved.provider.id, resolved.modelId, effectiveLevel);
      }
      if (resumeMark) {
        // Continuing a cut-off run: no new prompt, the saved conversation is the input.
        mark = resumeMark;
        this.activeMark = mark;
        targetContext.systemPrompt = this.getFullInstructions();
      } else {
        mark = this.prepareTurn(prompt, runOptions, targetContext);
      }
      this.persistNow();

      const providerOptions = buildProviderOptions(this.optionSource(), runOptions);

      // One rule for both sides: the loop keeps the history exactly when the retry below is going to run.
      let attempt = 0;
      const willRetry = (err: unknown): boolean =>
        attempt < this.runRetries && !attempts.used.outOfTurns && !runOptions.signal?.aborted && isRetryableRun(err);
      // A resumed run may have called a tool before it was cut off.
      const calledTool =
        !!resumeMark &&
        targetContext.messages
          .slice(resumeMark.i)
          .some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "tool_call"));
      const attempts: RunAttempts = {
        checkpoint: targetContext.checkpoint(),
        toolsExecuted: calledTool,
        willRetry,
        used: { turns: 0, toolCalls: 0, totalTokens: 0, outOfTurns: false },
      };

      const loopConfig = {
        agentName: this.name,
        ...(mark ? { runId: mark.id } : {}),
        attempts,
        provider: resolved.provider,
        modelId: resolved.modelId,
        context: targetContext,
        tools: this.tools,
        options: providerOptions,
        runOptions,
        maxTurns: this.maxTurns,
        ...(this.fileAccess ? { fileAccess: this.fileAccess } : {}),
        ...this.ownMediaDir(),
        ...this.backgroundLauncher(runOptions?.sessionId || this.sessionId),
        onFailure: this.onFailure,
        ...(this.captureRaw !== undefined ? { captureRaw: this.captureRaw } : {}),
        ...(this.chat ? { enforceBudget: (u?: TokenUsage) => this.enforceBudget(u) } : {}),
        onProgress: () => this.persistNow(),
        onTurnTiming: (t: TurnTimingTrace) => this.recordTurnTiming(mark, t),
        workTiming: (run: RunTimingTrace) => this.workFor(mark, run, steerInbox),
        onTurnUsage: (u: TokenUsage, spec: Parameters<typeof priceUsage>[1]) => this.recordTurnUsage(u, spec),
        onToolBatch: () => void (toolRecords.length = 0),
        onToolResult: (r: ToolResultRecord) => this.recordTool(r, toolRecords),
        openToolLog: (call: { name: string }, sid: string | undefined) => this.openToolLog(call, sid),
        ...(resumeMark ? { resume: { stored: this.storedToolResults(toolRecords) } } : {}),
        steerInbox,
        kept: [] as Array<string | ContentPart[]>,
        onSteerInjected: () => this.persistNow(),
        ...this.runMarkHooks(targetContext === this.context),
        // Loop enforces these (plus local timeout races).
        limits: { ...this.runLimits },
        prompts: this.prompts,
        ...(this.hooks ? { hooks: this.hooks } : {}),
        ...(this.output !== undefined ? { output: this.output } : {}),
        ...(this.buildCompactionLoopConfig(resolved, providerOptions)
          ? { compaction: this.buildCompactionLoopConfig(resolved, providerOptions) }
          : {}),
      };

      // A run that failed for a transient reason is tried again from where it stopped (the prompt is already in history,
      // finished tool calls are kept), holding the agent busy meanwhile; anything else fails at once.
      let res: AgentResponse;
      const failedAttempts: FailedAttempt[] = [];
      for (; ; attempt++) {
        try {
          res = await runAgentLoop(
            attempt === 0 ? loopConfig : { ...loopConfig, resume: { stored: this.storedToolResults(toolRecords) } }
          );
          break;
        } catch (err) {
          if (!willRetry(err)) throw addFailedAttempts(err, failedAttempts);
          const partial = (err as { partial?: FailedAttempt }).partial;
          if (partial?.usage) failedAttempts.push(partial);
          const delayMs = Math.max(
            RUN_RETRY_DELAYS_MS[Math.min(attempt, RUN_RETRY_DELAYS_MS.length - 1)]!,
            readRetryAfterMs(err) ?? 0
          );
          telemetryBus.emitWarning(
            "agent.run_retry",
            `[Agent Accelerator] Run failed (${err instanceof Error ? err.message : String(err)}); retry ${attempt + 1} of ${this.runRetries} in ${delayMs} ms.`,
            { sessionId: this.sessionId, attempt: attempt + 1, of: this.runRetries, delayMs }
          );
          try {
            await sleep(delayMs, runOptions?.signal);
          } catch (aborted) {
            throw addFailedAttempts(aborted, failedAttempts);
          }
        }
      }
      if (failedAttempts.length > 0) res = withFailedAttempts(res, failedAttempts);
      if (targetContext === this.context) this.mergeSubagentTraces(res.subagents); // the saved traces are the Agent's own
      this.persistNow();
      if (this.stateless && !this.collectingResults) {
        this.keepForSubagents(res, targetContext.messages, []);
        targetContext.messages = [];
        targetContext.thoughtSignatures = [];
      }
      return res;
    })();

    this.rc.current = {
      sessionId: runOptions?.sessionId || this.sessionId,
      steerInbox,
      abortController: runController,
      runPromise: task,
    };
    task.then(
      (res) => this.endRun(mark, res.finishReason === "stopped" ? "stopped" : "done", res.timing),
      (err) =>
        this.endRun(
          mark,
          isAbortError(err) ? "aborted" : "failed",
          (err as { partial?: { timing?: RunTimingTrace } })?.partial?.timing
        )
    );
    const cleanup = () => {
      try {
        this.cleanupMerge(runController);
      } catch {
        // why: cancelling or releasing something that is already closed is harmless.
      }
      if (this.rc.current?.runPromise === task) this.rc.finishCurrentRun();
    };
    task.then(cleanup, cleanup);
    return task;
  }

  // Returns `<session>/background/` store when the default session persists to a folder; in: wakeController, out: store or undefined.
  private backgroundTaskStore(): BackgroundTaskStore | undefined {
    const dir = this.persistConfig?.dir;
    if (!dir || this.stateless) return undefined;
    try {
      return BackgroundTaskStore.forSession(dir, this.sessionId);
    } catch {
      return undefined;
    }
  }

  // Maps a persisted completed/failed background task record into a `WakeDeliveryItem` for restart recovery; in: recoverBackgroundWork, out: WakeDeliveryItem.
  private wakeDeliveryFromRecord(record: BackgroundTaskRecord): WakeDeliveryItem {
    if (record.kind === "tool") {
      return toolDelivery(this.prompts, {
        taskId: record.id,
        callId: record.workerId,
        name: record.workerName,
        text: record.result?.text ?? record.error ?? "",
        failed: record.status === "failed",
        sessionId: this.sessionId,
      });
    }
    const message = formatBackgroundDelivery(this.prompts, {
      workerId: record.workerId,
      text: record.result?.text ?? "",
      error: record.error,
    });
    const metadata: SubAgentExecutionMetadata = record.result?.metadata ?? {
      name: record.workerName,
      model: "",
      provider: "",
      sessionId: record.workerSessionId,
      parentSessionId: this.sessionId,
      task: record.task,
      text: record.result?.text ?? record.error ?? "",
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      durationMs: Math.max(0, (record.finishedAt ?? Date.now()) - record.startedAt),
      turns: 0,
      toolCalls: [],
      ...(record.error ? { error: record.error } : {}),
    };
    return {
      taskId: record.id,
      workerId: record.workerId,
      workerName: record.workerName,
      kind: record.kind,
      status: record.status === "failed" ? "failed" : "completed",
      message,
      metadata,
      sessionId: this.sessionId,
    };
  }

  /** Resumes active background tasks and delivers finished-but-undelivered task records after restart/SIGKILL. @internal */
  recoverBackgroundWork(): void {
    if (this.closed || (this.parentSessionId !== undefined && !this.collectingResults)) return;
    const store = this.backgroundTaskStore();
    if (!store) return;
    const undelivered = store.listUndelivered().filter((r) => r.wake === true && this.isOwnTask(r));
    if (undelivered.length > 0) {
      this.wakeController.deliverItems(undelivered.map((record) => this.wakeDeliveryFromRecord(record)));
    }
    const active = store.listActive().filter((r) => r.wake === true && this.isOwnTask(r));
    if (active.length > 0) {
      this.beginChat(); // before they spend: the cap must know what the chat already has
      for (const record of active) if (record.kind === "tool") this.resumeToolTask(record);
      const workerTasks = active.filter((record) => record.kind !== "tool");
      if (workerTasks.length > 0) this.workers.recoverBackgroundTasks(workerTasks);
    }
  }

  // Takes up a background tool call a dead process left running: one that is safe to repeat runs again (checks and hooks included), any other is reported as interrupted; in: recoverBackgroundWork, out: a running call under its old task id.
  private resumeToolTask(record: BackgroundTaskRecord): void {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(record.task);
    } catch {
      // why: a hand-edited record: the tool's schema refuses what does not fit.
    }
    const call = { id: record.callId ?? record.workerId, name: record.workerName, arguments: args };
    const definition = resolveTool(this.tools, call.name).definition;
    const interrupted: ToolResultRecord = {
      id: call.id,
      name: call.name,
      result: "The program ended while it was running, and it is not safe to run again: it may have partly run.",
      isError: true,
      durationMs: 0,
    };
    const controller = new AbortController();
    const done =
      definition && (definition.idempotent === true || definition.replay === "safe")
        ? executeToolCalls({
            tools: this.tools,
            toolCalls: [call],
            agentName: this.name,
            sessionId: this.sessionId,
            signal: controller.signal,
            prompts: this.prompts,
            ...(this.hooks ? { hooks: this.hooks } : {}),
            ...(this.fileAccess?.roots ? { fileRoots: this.fileAccess.roots } : {}),
            ...(this.callDefaults.fetch ? { fetch: this.callDefaults.fetch } : {}),
            openToolLog: (c, sessionId) => this.openToolLog(c, sessionId),
          }).then(([result]) => result ?? interrupted)
        : Promise.resolve(interrupted);
    const cancel = (reason: string) => controller.abort(new Error(reason));
    this.toolTasks.start(call, this.sessionId, { done, cancel }, record.id);
  }

  // Closes saved tasks that cannot resume after a restart: named-session tasks are cancelled, and non-wake running tasks are marked failed; in: the constructor only (nothing runs yet), out: updated task records.
  private dropNamedSessionTasks(): void {
    if (this.parentSessionId !== undefined) return;
    const store = this.backgroundTaskStore();
    if (!store) return;
    for (const record of [...store.listUndelivered(), ...store.listActive()]) {
      if (!this.isOwnTask(record)) {
        store.markCancelled(record.id, { error: "its named session was gone after a restart" });
      } else if (record.status === "running" && record.wake !== true) {
        try {
          store.markFailed(record.id, "Interrupted by restart (wake was not enabled).");
        } catch {
          // why: a concurrently updated or unreadable record must not block startup.
        }
      }
    }
  }

  // Tells whether a saved background task belongs to the Agent's own session; in: a task record, out: recovery and the work span.
  private isOwnTask(record: BackgroundTaskRecord): boolean {
    return record.sessionId === undefined || record.sessionId === this.sessionId;
  }

  // The launcher of a run's `background: true` tools, when their result can still reach this Agent later: not a one-shot run, nor a worker whose task is over; in: the loop configs, out: `background` or nothing.
  private backgroundLauncher(sessionId: string): { background?: BackgroundToolLauncher } {
    if (this.oneShot || (this.parentSessionId !== undefined && !this.collectingResults)) return {};
    return { background: (call, task) => this.toolTasks.start(call, sessionId, task) };
  }

  // Injects settled background worker output into the active steerInbox of its own session without mutating prefix history; in: wakeController, out: boolean.
  private injectBackgroundCompletion(
    prompt: string,
    sessionId: string,
    on: { injected: () => void; missed: () => void }
  ): boolean {
    const active = this.rc.current;
    if (!active || active.sessionId !== sessionId) return false;
    const result = { saved: this.backgroundTaskStore() !== undefined, missed: on.missed };
    this.rc.injectResult(active, prompt, result, on.injected);
    return true;
  }

  // Starts an automatic idle wake-up streaming turn with appended completion text and notifies `onWake` listeners synchronously; in: wakeController, out: stream.
  private startBackgroundWakeTurn(
    prompt: string,
    metadata: SubAgentExecutionMetadata[],
    info: BackgroundWakeInfo
  ): AssistantMessageEventStream {
    this.startingWakeRun = true;
    this.wakeHistory = this.takeLaunchHistories(info.taskIds);
    let stream: AssistantMessageEventStream;
    try {
      const options = info.sessionId === this.sessionId ? undefined : { sessionId: info.sessionId };
      stream = this.startStreamingRun(prompt, options, metadata);
    } catch (err) {
      queueMicrotask(() => this.settleIdleWork()); // nothing will answer this delivery: the work it held open is over
      throw err;
    } finally {
      this.startingWakeRun = false;
      this.wakeHistory = [];
    }
    for (const listener of [...this.wakeListeners]) {
      try {
        listener(stream, info);
      } catch {
        // why: an application wake listener error must not derail the wake turn itself.
      }
    }
    return stream;
  }

  // Starts one streaming run: validates the model and thinking level synchronously, adds the prompt, builds the loop config and returns the loop's event stream, recording the run ending when it settles; in: stream()/pumpQueue, out: an AssistantMessageEventStream.
  private startStreamingRun(
    prompt: string | ContentPart[],
    options?: AgentRunOptions,
    seedSubagents?: SubAgentExecutionMetadata[]
  ): AssistantMessageEventStream {
    const resolved = resolveAgentModel(this.modelStringOrSpec, this.ownConnection);
    const effectiveLevel = levelOfThinking(options?.thinking) || this.thinkingConfig?.level;
    if (effectiveLevel) {
      validateModelThinking(resolved.provider.id, resolved.modelId, effectiveLevel);
    }
    // Named session routing (default: the agent's own session).
    const targetContext = this.getSessionContext(options?.sessionId || this.sessionId);
    const resumed = this.wakeHistory; // what a stateless wake turn goes on from
    const mark = this.prepareTurn(prompt, options, targetContext);
    this.persistNow();
    // Finished tool calls: the saved list for the Agent's own session, a private one for a named session (as in startNonStreamingRun).
    const toolRecords: SessionToolRecord[] = targetContext === this.context ? this.toolRecords : [];

    this.resetBudgetState();
    const runController = new AbortController();
    const mergedSignal = this.mergeUserSignal(options?.signal, runController);
    const runOptions: AgentRunOptions = { ...options, signal: mergedSignal };
    const steerInbox: SteerEntry[] = [];

    const providerOptions = buildProviderOptions(this.optionSource(), runOptions);

    const loopConfig = {
      agentName: this.name,
      ...(mark ? { runId: mark.id } : {}),
      provider: resolved.provider,
      modelId: resolved.modelId,
      context: targetContext,
      tools: this.tools,
      options: providerOptions,
      runOptions,
      maxTurns: this.maxTurns,
      ...(this.fileAccess ? { fileAccess: this.fileAccess } : {}),
      ...this.ownMediaDir(),
      ...this.backgroundLauncher(options?.sessionId || this.sessionId),
      onFailure: this.onFailure,
      ...(this.captureRaw !== undefined ? { captureRaw: this.captureRaw } : {}),
      ...(this.chat ? { enforceBudget: (u?: TokenUsage) => this.enforceBudget(u) } : {}),
      onProgress: () => this.persistNow(),
      onTurnTiming: (t: TurnTimingTrace) => this.recordTurnTiming(mark, t),
      workTiming: (run: RunTimingTrace) => this.workFor(mark, run, steerInbox),
      onTurnUsage: (u: TokenUsage, spec: Parameters<typeof priceUsage>[1]) => this.recordTurnUsage(u, spec),
      onToolBatch: () => void (toolRecords.length = 0),
      onToolResult: (r: ToolResultRecord) => this.recordTool(r, toolRecords),
      openToolLog: (call: { name: string }, sid: string | undefined) => this.openToolLog(call, sid),
      steerInbox,
      kept: [] as Array<string | ContentPart[]>,
      onSteerInjected: () => this.persistNow(),
      ...this.runMarkHooks(targetContext === this.context),
      // Loop enforces these (plus local timeout races).
      limits: { ...this.runLimits },
      prompts: this.prompts,
      ...(this.hooks ? { hooks: this.hooks } : {}),
      ...(this.output !== undefined ? { output: this.output } : {}),
      ...(this.buildCompactionLoopConfig(resolved, providerOptions)
        ? { compaction: this.buildCompactionLoopConfig(resolved, providerOptions) }
        : {}),
      ...(seedSubagents && seedSubagents.length > 0 ? { seedSubagents } : {}),
    };

    const s = streamAgentLoop(loopConfig);
    this.rc.current = {
      sessionId: options?.sessionId || this.sessionId,
      steerInbox,
      outerStream: s,
      runPromise: s.result(),
      abortController: runController,
    };
    s.result().then(
      (res) => {
        this.endRun(mark, res.finishReason === "stopped" ? "stopped" : "done", res.timing);
        try {
          if (targetContext === this.context) this.mergeSubagentTraces(res.subagents); // the saved traces are the Agent's own
          this.persistNow();
        } catch {
          // why: bookkeeping must never fail a run; the run result is what counts.
        }
        try {
          this.cleanupMerge(runController);
        } catch {
          // why: cancelling or releasing something that is already closed is harmless.
        }
        if (this.stateless && !this.collectingResults) {
          this.keepForSubagents(res, targetContext.messages, resumed);
          targetContext.messages = [];
          targetContext.thoughtSignatures = [];
        }
        if (this.rc.current?.outerStream === s) this.rc.finishCurrentRun();
      },
      (err) => {
        this.endRun(
          mark,
          isAbortError(err) ? "aborted" : "failed",
          (err as { partial?: { timing?: RunTimingTrace } })?.partial?.timing
        );
        try {
          this.cleanupMerge(runController);
        } catch {
          // why: cancelling or releasing something that is already closed is harmless.
        }
        if (this.rc.current?.outerStream === s) this.rc.finishCurrentRun();
      }
    );
    return s;
  }

  /**
   * Returns a snapshot of one sub-agent worker's trace by tracking id
   * (`SUBAGENT-NAME-{32hex}` or the raw 32-hex suffix). Sees live running
   * state: steps appear as the worker acts, not just after it finishes.
   *
   * @example `const trace = agent.track("RAM-RESEARCH-AGENT-9f2c…");`
   */
  track(trackingId: string): SubAgentTrace | undefined {
    return trackSubAgent(this, trackingId);
  }

  /** Session ids whose spawned workers this agent may inspect (default + named sessions); read by `agent-tracking.ts`. */
  ownedSessionIds(): ReadonlySet<string> {
    return new Set<string>([this.sessionId, ...this.named.ids()]);
  }

  /** Lists TrackingIDs of worker traces visible to this agent (deduped). */
  listTrackedSubAgents(): string[] {
    return listTrackedSubAgents(this);
  }

  /**
   * Subscribes to live updates of one worker trace. The callback fires on
   * every logged step; returns an unsubscribe fn.
   *
   * @example `const off = agent.subscribeToSubAgent(id, (t) => render(t));`
   */
  subscribeToSubAgent(trackingId: string, fn: (trace: SubAgentTrace) => void): () => void {
    return subscribeToSubAgentForSessions(trackingId, this.ownedSessionIds(), fn);
  }

  /**
   * Rewrites the configured session file now (when `persist` is set).
   * Called automatically after every step during runs; safe to call
   * manually. Never throws (failures route to `onPersistError`).
   *
   * Stateless agents skip persistence unless
   * `persist.allowStateless` is set. Calls in the same tick are
   * coalesced via a `queueMicrotask` single flight.
   */
  persistNow(): void {
    persistNow(this);
  }

  // Opens the log file of one tool call when this Agent persists its default session to a folder, else nothing; in: the executor, once per call, out: a writer for `tool-logs/<n>-<tool>.ndjson`.
  private openToolLog(call: { name: string }, sessionId: string | undefined): ToolLogWriter | undefined {
    const root = this.persistConfig?.dir;
    if (!root || this.stateless || sessionId !== this.sessionId) return undefined;
    const dir = sessionDirFor(root, this.sessionId);
    if (this.toolLogsDir !== dir || !this.toolLogs) {
      this.toolLogs = new ToolLogs(dir);
      this.toolLogsDir = dir;
    }
    return this.toolLogs.open(call);
  }

  /** Synchronous persistence write behind the coalesced `persistNow()` gate. */
  private doPersist(): void {
    doPersist(this);
  }

  /** Flushes persistence synchronously to disk (used after background fixed workers settle `fixedUsage`). @internal */
  flushPersist(): boolean {
    return doPersist(this);
  }

  /** Merges completed worker metadata (incl. steps) into this agent's trace registry. */
  private mergeSubagentTraces(subagents: SubAgentExecutionMetadata[]): void {
    mergeSubagentTraces(this, subagents);
  }

  /**
   * Exports this agent's conversation + config as a storable session snapshot.
   * Pair with `importSession` / `loadSessionFile` / `saveSessionFile`.
   *
   * @example `saveSessionFile(".session.json", agent, telemetry)`
   */
  exportSession(telemetry?: SessionTelemetry | SessionTotals | null): PersistedAgentSession {
    return buildSessionData(this, telemetry);
  }

  /**
   * Restores conversation + config from `exportSession` / `loadSessionFile` / `loadSessionDir`.
   * Restores messages, run marks, spending, sub-agent traces, and (when present) session id, model, thinking level,
   * instructions, cache and worker model. A session loaded with `loadSessionDir` also brings what it still had to do:
   * the saved results of a cut-off run's finished tool calls and the prompts that were waiting, held until `resume()`.
   * Moving to another session id lets go of the old one: its folder lock and its workers. No-ops on nullish input.
   *
   * @example `const saved = loadSessionFile(".session.json"); if (saved) agent.importSession(saved);`
   */
  importSession(data?: PersistedAgentSession | null): void {
    this.assertOpen();
    if (this.isBusy)
      throw new ValidationError(
        "[Agent Accelerator] importSession() during a run would break it: wait for it (waitForIdle()) or interrupt() it first."
      );
    importSessionInto(this, data);
  }

  // A stateless run drops its history when it ends, but the sub-agents it started still report to it: keep it for the wake turn of each of their tasks (the newest 64); `resumed` are the histories a wake turn went on from, which its own now replaces; in: a settled stateless run, out: launchHistories.
  private keepForSubagents(res: AgentResponse, messages: Message[], resumed: Message[][]): void {
    const history = messages.slice();
    for (const [taskId, kept] of this.launchHistories)
      if (resumed.includes(kept)) this.launchHistories.set(taskId, history);
    for (const turn of res.timing?.turns ?? []) {
      for (const sub of turn.subagents) if (sub.taskId) this.launchHistories.set(sub.taskId, history);
      for (const t of turn.tools) if (t.backgroundTaskId) this.launchHistories.set(t.backgroundTaskId, history);
    }
    for (const taskId of this.launchHistories.keys()) {
      if (this.launchHistories.size <= 64) break;
      this.launchHistories.delete(taskId);
    }
  }

  // The histories the reported tasks were started from, each once, forgotten as they are handed over; in: a wake turn's task ids, out: what it goes on from.
  private takeLaunchHistories(taskIds: readonly string[]): Message[][] {
    const found = new Set<Message[]>();
    for (const taskId of taskIds) {
      const history = this.launchHistories.get(taskId);
      if (history) found.add(history);
      this.launchHistories.delete(taskId);
    }
    return [...found];
  }

  // Adds the user prompt to the target context (fresh context when stateless, stable system prompt, additionalContext as a user prefix) and marks the run start for the default session; in: a run start, out: the new SessionRunMark.
  private prepareTurn(
    prompt: string | ContentPart[],
    options?: AgentRunOptions,
    target?: AgentContext
  ): SessionRunMark | undefined {
    // Prompt validation throws synchronously in both run() and
    // stream() (same timing; documented here).
    if (Array.isArray(prompt) && prompt.length === 0) {
      throw new ValidationError(
        "[Agent Accelerator] Prompt cannot be empty: pass a non-empty string or at least one content part."
      );
    }
    const ctx = target ?? this.getSessionContext(options?.sessionId || this.sessionId);
    if (this.stateless && !this.collectingResults) {
      // Stateless runs use a fresh ephemeral context (never shared); a wake turn goes on from the run that started the sub-agents it reports.
      ctx.messages = this.startingWakeRun ? this.wakeHistory.flat() : [];
      ctx.thoughtSignatures = [];
    }
    const fullInstructions = this.getFullInstructions();
    // C13: keep systemPrompt stable for Google implicit cache; additionalContext goes as user prefix, not system mutation
    if (options?.additionalContext) {
      // Preserve stable instructions as systemPrompt
      ctx.systemPrompt = fullInstructions;
      const prefix = `${fillPrompt(this.prompts.additionalContext, { context: options.additionalContext })}\n\n`;
      if (typeof prompt === "string") {
        prompt = prefix + prompt;
      } else if (Array.isArray(prompt)) {
        prompt = [{ type: "text", text: prefix } as ContentPart, ...prompt];
      }
    } else if (ctx.systemPrompt !== fullInstructions) {
      ctx.systemPrompt = fullInstructions;
    }
    const mark = ctx === this.context ? this.markRunStart(ctx) : undefined;
    ctx.addUserMessage(prompt);
    return mark;
  }

  // Keeps the run marks in step with one run's history: they follow a `beforeRequest` replacement and go back if the failed run is rolled back (only the Agent's own session has marks); in: a run's loop config, out: its two history hooks.
  private runMarkHooks(own: boolean): Pick<AgentLoopConfig, "onHistoryReplaced" | "onRolledBack"> {
    let before: Array<[SessionRunMark, number]> | undefined;
    return {
      onHistoryReplaced: (old, next) => {
        if (!own) return;
        before ??= this.runMarks.map((mark) => [mark, mark.i]);
        this.moveRunMarks(old, next);
      },
      onRolledBack: () => {
        if (before)
          this.runMarks.splice(0, this.runMarks.length, ...before.map(([mark, i]) => Object.assign(mark, { i })));
        before = undefined;
      },
    };
  }

  // Moves each run mark to where its run now starts after `beforeRequest` replaced the history: the first of the run's old messages that the new history still holds (the same object). A finished run with none left is dropped (its turn is gone); the running one is kept, at the start if nothing of it is left; in: the loop's onHistoryReplaced, out: runMarks.
  private moveRunMarks(old: Message[], next: Message[]): void {
    const at = new Map<Message, number>();
    next.forEach((m, i) => {
      if (!at.has(m)) at.set(m, i);
    });
    const sorted = [...this.runMarks].sort((a, b) => a.i - b.i);
    const gone = new Set<SessionRunMark>();
    sorted.forEach((mark, k) => {
      const end = Math.min(sorted[k + 1]?.i ?? old.length, old.length);
      let first: number | undefined;
      for (let j = Math.max(0, mark.i); j < end && first === undefined; j++) {
        const m = old[j];
        if (m) first = at.get(m);
      }
      if (first !== undefined) mark.i = first;
      else if (mark === this.activeMark) mark.i = 0;
      else gone.add(mark);
    });
    if (gone.size > 0) this.runMarks.splice(0, this.runMarks.length, ...this.runMarks.filter((m) => !gone.has(m)));
  }

  // Records where a run of the default session begins. A cut-off run it replaces is closed as abandoned, and the saved results of that run's finished tool calls go into the conversation first, so the model is told what really ran; a call with no saved result is answered "interrupted"; in: prepareTurn with the default session's context, out: runMarks and the conversation, saved by the session journal.
  private markRunStart(ctx: AgentContext): SessionRunMark {
    for (const old of this.runMarks) if (!old.end) old.end = "abandoned"; // a newer run replaces a cut-off one
    closeUnfinishedToolCalls(ctx, this.storedToolResults(), this.prompts);
    this.toolRecords.length = 0;
    const mark: SessionRunMark = { id: newRunId(), i: ctx.messages.length, at: Date.now() };
    this.runMarks.push(mark);
    this.activeMark = mark;
    this.workBefore.set(mark, this.joinOpenWork(this.startingWakeRun));
    return mark;
  }

  // Tells which open work a run that is starting belongs to: a wake turn always joins it, a queued follow-up joins work held by a waiting prompt, any other run joins it only while background work still goes on; otherwise the work is stale (its sub-agents were cancelled, say) and ends where it last was; in: markRunStart, out: the work to join, or undefined for new work.
  private joinOpenWork(isWake: boolean): WorkTimingTrace | undefined {
    const open = this.workSpan;
    if (!open) return undefined;
    if (isWake || this.workHeld === "queue" || this.hasBackgroundWork()) return open;
    this.endWork(closeWorkTiming(open, this.workLastAt ?? open.startedAt + open.activeMs));
    return undefined;
  }

  // Ends open work that nothing holds open any more and that no run is left to end (a sub-agent was cancelled, a waiting prompt was dropped, a wake turn could not start): it ends now; in: the registry's completion listener, the queue pump when it finds nothing to run, a failed wake start; out: workSpan and the marks' `work`.
  private settleIdleWork(): void {
    const open = this.workSpan;
    if (!open || this.rc.current !== null || this.rc.queue.length > 0 || this.hasBackgroundWork()) return;
    if (this.interrupted().length > 0) return; // a cut-off run or waiting prompts of a restart still wait for resume()
    this.endWork(closeWorkTiming(open, Date.now()));
    this.persistNow();
  }

  // True while a wake-enabled background sub-agent or a background tool of this session runs, or a result waits to reach this agent; in: joinOpenWork and workFor, out: boolean.
  private hasBackgroundWork(): boolean {
    return (
      (this.workerRegistry?.awaitingWake() ?? 0) > 0 ||
      this.toolTasks.activeFor(this.sessionId) ||
      this.wakeController.hasQueuedDelivery()
    );
  }

  // Works out the `work` a finishing run belongs to: the work it joined plus this run, ended when nothing holds it open (no background sub-agent going, no prompt waiting); pure apart from remembering what held it, so a retried run is worked out again from the same start; in: the loop's `workTiming` hook, out: the run timing's `work`.
  private workFor(
    mark: SessionRunMark | undefined,
    run: RunTimingTrace,
    inbox: readonly unknown[]
  ): WorkTimingTrace | undefined {
    if (!mark) return undefined; // a named session has no run mark and no work
    const hold = this.hasBackgroundWork()
      ? "background"
      : inbox.length > 0 || this.rc.queue.length > 0
        ? "queue"
        : undefined;
    this.workHold.set(mark, hold);
    const before = this.workBefore.has(mark) ? this.workBefore.get(mark) : this.workSpan;
    return extendWorkTiming(before, { id: mark.id, startedAt: mark.at, endedAt: run.endedAt }, hold === undefined);
  }

  // Remembers where a run left the work: still open (held by something) or ended, in which case every earlier run of it gets the final figure too; in: endRun with the run's timing, out: workSpan and the marks' `work`.
  private commitWork(mark: SessionRunMark, timing: RunTimingTrace): void {
    const work = timing.work;
    if (!work) return;
    if (work.endedAt !== undefined) {
      this.endWork(work);
      return;
    }
    this.workSpan = work;
    this.workHeld = this.workHold.get(mark);
    this.workLastAt = timing.endedAt;
  }

  /** Picks the open work up again from the run marks now in place (after a restart, a session import or `reset()`): the newest saved run that belongs to work still open keeps it open when something can go on (a cut-off run, waiting prompts, a background sub-agent that will report back); otherwise it ended where it last was. @internal */
  restoreWork(): void {
    this.workSpan = undefined;
    this.workHeld = undefined;
    this.workLastAt = undefined;
    for (let i = this.runMarks.length - 1; i >= 0; i--) {
      const timing = this.runMarks[i]?.timing;
      const work = timing?.work;
      if (!timing || !work) continue; // a cut-off run has none yet: look at the one before
      if (work.endedAt !== undefined) return; // the newest work ended: nothing is open
      const resumable = this.runMarks.some((m) => !m.end) || this.rc.held.length > 0 || this.hasWakeTasksOnDisk();
      if (!resumable) {
        this.endWork(closeWorkTiming(work, timing.endedAt)); // nothing will go on: it ended where it last was
        return;
      }
      this.workSpan = work;
      this.workLastAt = timing.endedAt;
      this.workHeld = this.rc.held.length > 0 ? "queue" : "background";
      return;
    }
  }

  // True when the saved background task records hold a wake-enabled task that still runs or whose result was never delivered; in: restoreWork and recoverSession, out: boolean.
  private hasWakeTasksOnDisk(): boolean {
    const store = this.backgroundTaskStore();
    if (!store) return false;
    return [...store.listActive(), ...store.listUndelivered()].some((r) => r.wake === true && this.isOwnTask(r));
  }

  // Ends the open work: forgets it and gives every run that belongs to it the final figure (a run that ended earlier saw it still open); in: commitWork and joinOpenWork, out: runMarks timing.
  private endWork(work: WorkTimingTrace): void {
    this.workSpan = undefined;
    this.workHeld = undefined;
    this.workLastAt = undefined;
    for (const m of this.runMarks) {
      if (m.timing?.work?.id === work.id && m.timing.work.endedAt === undefined) m.timing = { ...m.timing, work };
    }
  }

  /** The Agent's own session's waiting prompts (steers not yet injected, queued follow-ups), as the journal saves them; a named session lives in memory only, so its prompts are never saved. @internal */
  pendingPrompts(): SessionPending {
    const own = (sessionId: string | undefined) => !sessionId || sessionId === this.sessionId;
    const pack = (e: { prompt: string | ContentPart[]; options?: AgentRunOptions }) => ({
      prompt: e.prompt,
      ...(e.options?.additionalContext ? { additionalContext: e.options.additionalContext } : {}),
    });
    return {
      // A steer only ever joins a run of its own session, so the running run's session is the steer's.
      // A sub-agent's result is not saved here when its task record already holds it: a restart would deliver it twice.
      steer: own(this.rc.current?.sessionId)
        ? (this.rc.current?.steerInbox ?? []).filter((e) => !e.result?.saved).map(pack)
        : [],
      queue: [...this.rc.held, ...this.rc.queue].filter((e) => own(e.options?.sessionId)).map(pack),
    };
  }

  /**
   * Runs one or more model/tool turns and resolves to a normalized AgentResponse.
   * @example `const response = await agent.run("Summarize this document");`
   */
  run(
    prompt: string | ContentPart[],
    options: AgentRunOptions & { stream: true } & (
        | { onDelta: NonNullable<AgentRunOptions["onDelta"]> }
        | { onThinkingDelta: NonNullable<AgentRunOptions["onThinkingDelta"]> }
        | { onEvent: NonNullable<AgentRunOptions["onEvent"]> }
      )
  ): Promise<AgentResponse> & AsyncIterable<StreamEvent>;
  run(prompt: string | ContentPart[], options: AgentRunOptions & { stream: true }): AssistantMessageEventStream;
  run(prompt: string | ContentPart[], options?: AgentRunOptions): Promise<AgentResponse>;
  run(prompt: string | ContentPart[], options?: AgentRunOptions): Promise<AgentResponse> | AssistantMessageEventStream {
    // Prompt validation throws synchronously in both run() and
    // stream() (same timing; async work starts only after validation).
    this.assertOpen();
    this.assertPromptValid(prompt);
    const isStream = options?.stream === true;
    if (isStream) {
      const hasCallbacks = !!(options?.onDelta || options?.onThinkingDelta || options?.onEvent);
      const s = this.stream(prompt, options);
      if (hasCallbacks) {
        // Make `await agent.run(..., {stream:true, onDelta})` resolve to final response
        // while still streaming via callbacks. The returned value stays iterable/on-able.
        return Object.assign(s.result(), {
          [Symbol.asyncIterator]: s[Symbol.asyncIterator].bind(s),
          on: s.on.bind(s),
          off: s.off.bind(s),
          result: s.result.bind(s),
          cancel: s.cancel.bind(s),
          onCancel: s.onCancel.bind(s),
          isCancelled: s.isCancelled.bind(s),
        });
      }
      return s;
    }

    if (options?.requestId !== undefined)
      return this.submitOnce(options.requestId, prompt, () => this.run(prompt, { ...options, requestId: undefined }));

    // Mid-session: busy agent serializes via steer (same turn) or queue (next turn), or stops the active run and starts this prompt (interrupt).
    // Between a run and the next waiting prompt the agent is still busy: a new prompt must not go ahead of those waiting.
    if (this.rc.current || this.rc.queue.length > 0) {
      if (options?.enqueue === "interrupt") {
        return new Promise<AgentResponse>((resolve, reject) =>
          this.rc.queueUrgent({ prompt, options, isStream: false, resolve, reject })
        );
      }
      // A prompt for another session never joins the running conversation: it waits for its own run. With no run
      // active (waiting prompts are about to start) there is nothing to join, so it lines up too.
      if (!this.isActiveSession(options)) {
        this.assertPromptValid(prompt);
        return this.enqueueFollowUp(prompt, options);
      }
      this.assertEnqueueAllowed(options?.enqueue);
      const mode = this.rc.resolveEnqueueMode(options?.enqueue);
      if (mode === "steer" && this.rc.current) {
        this.assertPromptValid(prompt);
        return this.rc.steerInto(this.rc.current, prompt, options);
      }
      if (this.midSessionConfig.whenBusy === "steer") {
        throw new ConfigError(
          '[Agent Accelerator] enqueue "queue" is disabled by midSession.whenBusy "steer". Use steer() or set whenBusy to "auto"/"queue".'
        );
      }
      this.assertPromptValid(prompt);
      return this.enqueueFollowUp(prompt, options);
    }

    return this.startNonStreamingRun(prompt, options);
  }

  /**
   * Convenience API: non-streaming alias for run, or a text-delta async iterable when streaming.
   * @example `const response = await agent.ask("What is the answer?");`
   */
  ask(
    prompt: string | ContentPart[],
    optionsOrStream?: boolean | AgentRunOptions
  ): Promise<AgentResponse> & AsyncIterable<string | StreamEvent> {
    const isStream = typeof optionsOrStream === "boolean" ? optionsOrStream : optionsOrStream?.stream === true;

    const runOpts: AgentRunOptions = typeof optionsOrStream === "object" ? optionsOrStream : { stream: isStream };

    if (isStream) {
      const stream = this.stream(prompt, runOpts); // wires the callbacks of runOpts
      const stringStream = {
        [Symbol.asyncIterator]: async function* () {
          try {
            for await (const chunk of stream) {
              if (chunk.type === "text_delta" && chunk.delta) {
                yield chunk.delta;
              }
            }
          } finally {
            // Breaking out early must stop the underlying provider stream
            // instead of leaving the HTTP connection running in the background.
            stream.cancel();
          }
        },
        result: () => stream.result(),
        on: (evt: string, fn: StreamEventListener) => stream.on(evt, fn),
        cancel: () => stream.cancel(),
        onCancel: (fn: () => void) => stream.onCancel(fn),
        isCancelled: () => stream.isCancelled(),
      };
      // Make await work (resolves to AgentResponse)
      const resultPromise = stream.result();
      // why: `stringStream` yields text and now also has `then`/`catch`, which is the promise-and-iterable type `ask` promises.
      return Object.assign(stringStream, {
        then: resultPromise.then.bind(resultPromise),
        catch: resultPromise.catch.bind(resultPromise),
      }) as unknown as Promise<AgentResponse> & AsyncIterable<string | StreamEvent>;
    }

    // why: `run` with `stream: true` returns the stream that is also awaitable, but its overloads do not say so for this union.
    return this.run(prompt, runOpts) as unknown as Promise<AgentResponse> & AsyncIterable<string | StreamEvent>;
  }

  /**
   * Starts a stream of text, thinking, tool, sub-agent, usage, and completion events.
   * @example
   * ```ts
   * for await (const event of agent.stream("Explain this")) {
   *   if (event.type === "text_delta") process.stdout.write(event.delta ?? "");
   * }
   * ```
   */
  stream(prompt: string | ContentPart[], options?: AgentRunOptions): AssistantMessageEventStream {
    // Same sync validation timing as run().
    this.assertOpen();
    this.assertPromptValid(prompt);
    if (options?.requestId !== undefined)
      throw new ValidationError(
        "[Agent Accelerator] requestId works with run(), queue(), steer() and ask(), not with stream(): a stream cannot be shared between two callers."
      );
    // Mid-session: busy agent serializes via steer (same turn) or queue (next turn). As in run(), waiting prompts count.
    if (this.rc.current || this.rc.queue.length > 0) {
      const urgent = options?.enqueue === "interrupt"; // stops the active run and goes first, in every mode and whatever the queue holds
      const requestedStream = options?.enqueue === "interrupt" ? undefined : options?.enqueue;
      const otherSession = !this.isActiveSession(options); // never joins the running conversation: it waits for its own run
      if (!otherSession) this.assertEnqueueAllowed(requestedStream);
      const mode = urgent || otherSession ? "queue" : this.rc.resolveEnqueueMode(requestedStream);
      if (mode === "steer" && this.rc.current) {
        this.assertPromptValid(prompt);
        // Its own stream: the run's events from the moment the steer joins, or the follow-up run that answers it.
        const own = new AssistantMessageEventStream();
        this.wireStreamCallbacks(own, options);
        void this.rc.steerInto(this.rc.current, prompt, options, own);
        return own;
      }
      if (!urgent && !otherSession && this.midSessionConfig.whenBusy === "steer") {
        throw new ConfigError(
          '[Agent Accelerator] enqueue "queue" is disabled by midSession.whenBusy "steer". Use steer() or set whenBusy to "auto"/"queue".'
        );
      }
      this.assertPromptValid(prompt);
      if (!urgent) this.assertQueueRoom();
      const deferred = new AssistantMessageEventStream();
      this.wireStreamCallbacks(deferred, options);
      // Notify the active stream (if any) that a follow-up was queued.
      if (!urgent) this.announceQueued(prompt, this.rc.queue.length + 1);
      const queuedEntry: QueuedPrompt = {
        prompt,
        options,
        isStream: true,
        deferredStream: deferred,
        resolve: noop,
        reject: noop,
      };
      const done = new Promise<AgentResponse>((resolve, reject) => {
        queuedEntry.resolve = resolve;
        queuedEntry.reject = reject;
      });
      // Keep result() in sync: deferred ends when the queued turn completes.
      done.then(noop, noop);
      // Forward cancellation before start: drop from queue and fail.
      deferred.onCancel(() => {
        try {
          const idx = this.rc.queue.indexOf(queuedEntry);
          if (idx >= 0) {
            this.rc.queue.splice(idx, 1);
            queuedEntry.reject(abortError("Stream aborted"));
            try {
              deferred.fail(abortError("Stream aborted"));
            } catch {
              // why: a promise or stream that has already settled cannot be settled twice, and that is fine.
            }
          }
        } catch {
          // why: a promise or stream that has already settled cannot be settled twice, and that is fine.
        }
      });
      if (urgent) {
        this.rc.queueUrgent(queuedEntry);
      } else {
        this.rc.queue.push(queuedEntry);
        this.persistNow();
      }
      // Attach deferred completion to queued promise without exposing it.
      // Real events are piped in pumpQueue() when the turn starts.
      void done.then(
        (res) => {
          // If pump already piped via real stream, deferred is already ended.
          // Otherwise (edge), end it here.
          try {
            if (!isPiped(deferred)) {
              deferred.push({
                type: "done",
                delta: "",
                usage: res.usage,
                finishReason: res.finishReason,
                responseId: res.responseId,
              });
              deferred.end(res);
            }
          } catch {
            // why: a promise or stream that has already settled cannot be settled twice, and that is fine.
          }
        },
        (err) => {
          try {
            if (!isPiped(deferred)) {
              deferred.fail(err instanceof Error ? err : new Error(String(err)));
            }
          } catch {
            // why: a promise or stream that has already settled cannot be settled twice, and that is fine.
          }
        }
      );
      return deferred;
    }

    const s = this.startStreamingRun(prompt, options);
    this.wireStreamCallbacks(s, options);
    return s;
  }

  // Attaches the caller's onEvent/onDelta/onThinkingDelta callbacks to a stream; in: stream()/pumpQueue, out: listeners on the stream.
  private wireStreamCallbacks(s: AssistantMessageEventStream, options?: AgentRunOptions): void {
    if (options?.onEvent) s.on("*", options.onEvent);
    const onDelta = options?.onDelta;
    if (onDelta) s.on("text_delta", (e) => onDelta(e.delta ?? "", e));
    const onThinkingDelta = options?.onThinkingDelta;
    if (onThinkingDelta) s.on("thinking_delta", (e) => onThinkingDelta(e.thinkingDelta ?? "", e));
  }
}

/** What a failed run attempt got done before it failed (the `partial` the loop attaches to its error). */
type FailedAttempt = Partial<AgentResponse> & { usage: TokenUsage };

// Adds what earlier failed attempts did to the `partial` of the error a run ends with, so it reports every action and token; in: the retry loop's last error + each earlier attempt's `err.partial`, out: the same error.
function addFailedAttempts(error: unknown, failed: FailedAttempt[]): unknown {
  if (failed.length === 0 || error === null || typeof error !== "object") return error;
  const last = (Reflect.get(error, "partial") ?? {}) as Partial<FailedAttempt>;
  const all = [...failed, last];
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for (const attempt of all) if (attempt.usage) accumulateUsage(usage, attempt.usage);
  Reflect.set(error, "partial", {
    ...last,
    usage,
    cost: usage.cost,
    turns: all.reduce((n, attempt) => n + (attempt.turns ?? 0), 0),
    toolCalls: all.flatMap((attempt) => attempt.toolCalls ?? []),
    toolResults: all.flatMap((attempt) => attempt.toolResults ?? []),
    subagents: all.flatMap((attempt) => attempt.subagents ?? []),
  });
  return error;
}

// Adds what failed attempts already did (tool calls, results, workers, turns, token usage) to the response of the attempt that finally worked, so a retry never hides side effects or cost; in: the final response + each failed attempt's `err.partial`, out: the run's AgentResponse.
function withFailedAttempts(res: AgentResponse, failed: FailedAttempt[]): AgentResponse {
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for (const f of failed) accumulateUsage(usage, f.usage);
  accumulateUsage(usage, res.usage);
  return new AgentResponse({
    text: res.text,
    ...(res.parsed !== undefined ? { parsed: res.parsed } : {}),
    thinking: res.thinking,
    thoughtSignature: res.thoughtSignature,
    toolCalls: [...failed.flatMap((f) => f.toolCalls ?? []), ...res.toolCalls],
    toolResults: [...failed.flatMap((f) => f.toolResults ?? []), ...res.toolResults],
    subagents: [...failed.flatMap((f) => f.subagents ?? []), ...res.subagents],
    usage,
    responseId: res.responseId,
    model: res.model,
    provider: res.provider,
    finishReason: res.finishReason,
    rawFinishReason: res.rawFinishReason,
    durationMs: res.durationMs,
    ...(res.timing ? { timing: res.timing } : {}),
    raw: res.raw,
    turns: res.turns + failed.reduce((n, f) => n + (typeof f.turns === "number" ? f.turns : 0), 0),
    providerSteps: res.providerSteps,
  });
}
