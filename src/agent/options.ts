/**
 * Option handling for an Agent: the normalized run limits, the thinking level, the tool choice and the one function
 * that turns agent config plus per-run options into what every provider call receives.
 */
import type {
  AgentConfig,
  AgentRunOptions,
  RetryPolicyConfig,
  ThinkingOption,
  ToolChoiceOption,
} from "../types/agent.ts";
import type { ModelSpec, ProviderRequestOptions, StructuredOutputSpec } from "../types/model.ts";
import type { CacheOption, ServiceTier, ThinkingConfig, ThinkingLevel } from "../types/core.ts";
import type { Prompts } from "../prompts/prompts.ts";
import { validateModelThinking } from "../models/catalog.ts";
import { telemetryBus } from "../telemetry.ts";
import { providerStateKey } from "../providers.ts";

/** The bare level of a `thinking` option (`"high"` or `{ level: "high" }`); in: the Agent constructor, the run starters and `buildProviderOptions`, out: a level or undefined. */
export function levelOfThinking(thinking: ThinkingOption | undefined): ThinkingLevel | undefined {
  return typeof thinking === "string" ? thinking : thinking?.level;
}

/**
 * Resolves a per-run thinking override without mutating agent config.
 */
export function resolveEffectiveThinking(base?: ThinkingConfig, overrideLevel?: string): ThinkingConfig | undefined {
  if (!overrideLevel) return base;
  if (overrideLevel === "none") return { enabled: false, level: "none", budgetTokens: 0 };
  if (overrideLevel === "dynamic") return { enabled: true, level: "dynamic", budgetTokens: -1 };
  return { enabled: true, level: overrideLevel as ThinkingConfig["level"] };
}

/** Normalized per-run limits. Sub-agents inherit these unless overridden. */
export interface AgentRunLimits {
  maxTurns?: number;
  deadlineMs?: number;
  maxToolCallsPerRun?: number;
  maxTotalTokens?: number;
  requestTimeoutMs: number;
  firstByteTimeoutMs: number;
  streamIdleTimeoutMs: number;
}

/** Resolves `config.limits` with defaults (timeouts tolerate reasoning). */
export function resolveAgentLimits(config: { limits?: object }): AgentRunLimits {
  const raw: Record<string, unknown> = { ...config.limits };
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const maxTurns = num(raw.maxTurns);
  const deadlineMs = num(raw.deadlineMs);
  const maxToolCallsPerRun = num(raw.maxToolCallsPerRun);
  const maxTotalTokens = num(raw.maxTotalTokens);
  return {
    ...(maxTurns !== undefined ? { maxTurns: Math.max(1, Math.floor(maxTurns)) } : {}),
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    ...(maxToolCallsPerRun !== undefined ? { maxToolCallsPerRun: Math.max(1, Math.floor(maxToolCallsPerRun)) } : {}),
    ...(maxTotalTokens !== undefined ? { maxTotalTokens: Math.max(1, Math.floor(maxTotalTokens)) } : {}),
    ...resolveNetworkTimeouts(raw),
  };
}

/** The three network timeouts of a `limits` object in ms (300 s for a call, 120 s to the first byte, 300 s of silence on a stream): `0` or `Infinity` turns one off, and anything that is not a number gets the default. */
export function resolveNetworkTimeouts(limits: Record<string, unknown> | undefined): {
  requestTimeoutMs: number;
  firstByteTimeoutMs: number;
  streamIdleTimeoutMs: number;
} {
  // One timeout value: a number (not NaN) is kept, anything else is unset so the default applies; in: the three reads below, out: ms or undefined.
  const timeout = (v: unknown): number | undefined => (typeof v === "number" && !Number.isNaN(v) ? v : undefined);
  return {
    requestTimeoutMs: timeout(limits?.["requestTimeoutMs"]) ?? 300_000,
    firstByteTimeoutMs: timeout(limits?.["firstByteTimeoutMs"]) ?? 120_000,
    streamIdleTimeoutMs: timeout(limits?.["streamIdleTimeoutMs"]) ?? 300_000,
  };
}

/** The Agent settings `buildProviderOptions` reads. */
export interface ProviderOptionSource {
  apiKey?: string;
  baseUrl?: string;
  customHeaders?: Record<string, string>;
  thinkingConfig?: ThinkingConfig;
  cache?: CacheOption;
  serviceTier?: ServiceTier;
  sessionId: string;
  /** Tells this Agent's provider state apart from another Agent's on the same session id. */
  stateOwner: string;
  outputSpec?: StructuredOutputSpec;
  prompts: Prompts;
  googleTier?: "free" | "paid";
  callDefaults: {
    toolChoice?: ToolChoiceOption;
    maxOutputTokens?: number;
    retry?: RetryPolicyConfig;
    env?: Record<string, string>;
    fetch?: typeof fetch;
  };
}

/**
 * Single place that turns agent config + per-run options into the options
 * every provider call receives. Per-run values override agent defaults
 * (objects such as `retry` and `env` merge key by key).
 */
export function buildProviderOptions(
  agent: ProviderOptionSource,
  runOptions: AgentRunOptions | undefined
): ProviderRequestOptions {
  const d = agent.callDefaults;
  const sessionId = runOptions?.sessionId || agent.sessionId;
  const toolChoice = normalizeToolChoiceOption(runOptions?.toolChoice ?? d.toolChoice);
  const retry = { ...d.retry, ...runOptions?.retry };
  const env = { ...d.env, ...runOptions?.env };
  const maxOutputTokens = runOptions?.maxOutputTokens ?? d.maxOutputTokens;
  const fetchImpl = runOptions?.fetch ?? d.fetch;
  return {
    apiKey: agent.apiKey,
    baseUrl: agent.baseUrl,
    headers: { ...(agent.customHeaders ?? {}), ...(runOptions?.headers ?? {}) },
    thinking: resolveEffectiveThinking(agent.thinkingConfig, levelOfThinking(runOptions?.thinking)),
    ...(agent.cache ? { cache: agent.cache } : {}),
    serviceTier: agent.serviceTier,
    sessionId,
    stateKey: providerStateKey(sessionId, agent.stateOwner),
    ...(agent.outputSpec ? { output: agent.outputSpec } : {}),
    prompts: {
      structuredOutput: agent.prompts.structuredOutput,
      toolBridge: agent.prompts.toolBridge,
      mediaOmitted: agent.prompts.mediaOmitted,
    },
    ...(agent.googleTier ? { googleTier: agent.googleTier } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
    ...(retry.maxRetries !== undefined ? { maxRetries: retry.maxRetries } : {}),
    ...(retry.maxDelayMs !== undefined ? { maxRetryDelayMs: retry.maxDelayMs } : {}),
    ...(retry.baseDelayMs !== undefined ? { retryBaseDelayMs: retry.baseDelayMs } : {}),
    ...(retry.budgetMs !== undefined ? { retryBudgetMs: retry.budgetMs } : {}),
  };
}

/** Normalizes the `thinking` option (levels: none, dynamic, minimal, low, medium, high, xhigh, max) into provider-neutral thinking settings; `fallbackLevel` is the level a `ModelProvider.*` result carries. */
export function normalizeThinking(config: AgentConfig, fallbackLevel?: string): ThinkingConfig | undefined {
  const rawLevel = levelOfThinking(config.thinking) ?? fallbackLevel;
  if (typeof config.thinking === "object" && config.thinking?.budgetTokens !== undefined) {
    // No provider maps an explicit token budget yet: say so instead of ignoring it silently.
    telemetryBus.emitWarning(
      "config.thinking_budget_ignored",
      "[Agent Accelerator] thinking.budgetTokens is not forwarded by any provider adapter yet; the level alone is used.",
      { budgetTokens: config.thinking.budgetTokens }
    );
  }
  const level = rawLevel as ThinkingLevel | undefined;

  if (!level) return undefined;

  // Validate model thinking from catalog if model is configured
  if (config.model) {
    try {
      const wrapped = config.model as { model?: string | ModelSpec } | string | ModelSpec;
      const rawModel =
        typeof wrapped === "object" && "model" in wrapped && wrapped.model
          ? wrapped.model
          : (wrapped as string | ModelSpec);
      const modelStr = typeof rawModel === "string" ? rawModel : rawModel?.id || "";
      const provStr =
        typeof rawModel === "object" && rawModel?.provider
          ? rawModel.provider
          : modelStr.includes("/")
            ? modelStr.split("/")[0]
            : "";
      const actualModelId = modelStr.includes("/") ? modelStr.split("/").slice(1).join("/") : modelStr;
      if (actualModelId) {
        validateModelThinking(provStr || "openrouter", actualModelId, level);
      }
    } catch (e) {
      throw e;
    }
  }

  if (level === "none") {
    return { enabled: false, level: "none", budgetTokens: 0 };
  }
  if (level === "dynamic") {
    return { enabled: true, level: "dynamic", budgetTokens: -1 };
  }
  return { enabled: true, level };
}

/** Maps the public `toolChoice` option onto the provider wire-neutral form. */
function normalizeToolChoiceOption(choice: ToolChoiceOption | undefined): ProviderRequestOptions["toolChoice"] {
  if (!choice) return undefined;
  if (typeof choice === "string") return choice;
  if (choice.tool) return { type: "function", function: { name: choice.tool } };
  return choice.mode;
}
