import type { ThinkingConfig, CacheOption, ServiceTier, TokenUsage } from "./core.ts";
import type { ProviderContext, ProviderSteps } from "./message.ts";
import type { StandardToolDeclaration, ToolCallRecord } from "./tool.ts";
import type { AssistantMessageEventStream } from "../streaming/event-stream.ts";
import type { Prompts } from "../prompts/prompts.ts";
import type { ProviderImageRequest, ProviderImageResult } from "./image.ts";
import type { ProviderEmbeddingRequest, ProviderEmbeddingResult } from "./embedding.ts";
import type { ProviderDecisionRequest, ProviderDecisionResult } from "./decision.ts";
import type { ProviderVideoRequest, ProviderVideoResult, ProviderVideoResumeRequest } from "./video.ts";

// ---------------------------------------------------------------------------
// Provider identity: matches models.dev provider keys
// Known first-class: google | openrouter | openai, plus aliases. Allow string for future.
// ---------------------------------------------------------------------------
/** Supported provider IDs plus arbitrary custom prefixes. */
export type ProviderId = "google" | "openrouter" | "openai" | "anthropic" | (string & {});

// ---------------------------------------------------------------------------
// Raw models.dev shapes, 1:1 with https://models.dev/api.json
// ---------------------------------------------------------------------------
export interface ModelLimit {
  /** Total context window (input + output); `ModelSpec.contextWindow`. */
  context: number;
  /** Max output tokens; `ModelSpec.maxOutputTokens`. */
  output: number;
  /** Optional extra limits (e.g. input) */
  input?: number;
  [k: string]: unknown;
}

export interface ModelCost {
  input?: number; // $ per 1M input tokens
  output?: number; // $ per 1M output tokens
  cache_read?: number;
  cache_write?: number;
  // provider-specific: input_audio, etc.
  input_audio?: number;
  // tiered pricing when context > threshold
  tiers?: Array<{
    tier: { type: string; size: number };
    input: number;
    output: number;
    cache_read?: number;
  }>;
  context_over_200k?: { input: number; output: number; cache_read: number };
  [k: string]: unknown;
}

export interface ModelModalities {
  input: Array<"text" | "image" | "audio" | "video" | "pdf">;
  output: Array<"text" | "image" | "audio" | "video">;
}

export type ReasoningOption =
  | { type: "toggle" }
  | { type: "effort"; values: string[] }
  | { type: "budget_tokens"; min: number; max: number };

export interface RawModelData {
  id: string;
  name: string;
  description?: string;
  family?: string;
  attachment?: boolean;
  reasoning?: boolean;
  reasoning_options?: ReasoningOption[];
  tool_call?: boolean;
  structured_output?: boolean;
  temperature?: boolean;
  knowledge?: string;
  release_date?: string;
  last_updated?: string;
  status?: string;
  open_weights?: boolean;
  modalities?: ModelModalities;
  limit?: ModelLimit;
  cost?: ModelCost;
  provider?: { npm?: string; api?: string };
  api?: string;
  [k: string]: unknown;
}

// ---------------------------------------------------------------------------
// Capabilities — normalized from raw flags
// ---------------------------------------------------------------------------
export interface ModelCapabilities {
  supportsThinking?: boolean;
  supportsThinkingBudget?: boolean;
  supportsThinkingLevel?: boolean;
  supportsImplicitCaching?: boolean;
  supportsExplicitCaching?: boolean;
  supportsLongCacheRetention?: boolean;
  supportsParallelToolCalls?: boolean;
  supportsStreaming?: boolean;
  supportsStructuredOutput?: boolean;
  // derived
  supportsReasoningToggle?: boolean;
  supportsReasoningEffort?: boolean;
}

// ---------------------------------------------------------------------------
// Pricing — normalized per-1M
// ---------------------------------------------------------------------------
interface ModelPricing {
  inputPerMillion?: number;
  outputPerMillion?: number;
  cacheReadPerMillion?: number;
  cacheWritePerMillion?: number;
  inputAudioPerMillion?: number;
}

// ---------------------------------------------------------------------------
// ModelSpec — single source from models.dev, plus the raw entry
// ---------------------------------------------------------------------------
/** Normalized model catalog entry used for routing, validation, and pricing. */
export interface ModelSpec {
  id: string;
  provider: ProviderId;
  name: string;
  description?: string;
  family?: string;
  api?: string; // agent-accel-style: openai-completions | openai-responses | anthropic-messages | google-generative-ai etc.
  /** Total context window in tokens (input + output), from the catalog's `limit.context` (`limit.input` when it has none). */
  contextWindow: number;
  /** Most output tokens in one reply, from the catalog's `limit.output`. */
  maxOutputTokens: number;
  // models.dev fields, as the catalog has them
  cost?: ModelCost;
  modalities?: ModelModalities;
  reasoning?: boolean;
  reasoning_options?: ReasoningOption[];
  tool_call?: boolean;
  attachment?: boolean;
  knowledge?: string;
  release_date?: string;
  last_updated?: string;
  capabilities: ModelCapabilities;
  pricing?: ModelPricing;
  compat?: Record<string, unknown>;
  // raw passthrough for advanced checks
  raw?: RawModelData;
}

// ---------------------------------------------------------------------------
// Structured outputs — normalized, provider-agnostic spec.
// Canonical input is `AgentConfig.output` (Zod, JSON Schema, or explicit
// `{ name, schema, strict }`); `normalizeStructuredOutput` in
// `src/providers.ts` produces this shape for adapters.
// ---------------------------------------------------------------------------
/** Normalized structured-output request passed from Agent to providers. */
export interface StructuredOutputSpec {
  /** Format name (1-64 chars, `[a-zA-Z0-9_-]`). Defaults to `structured_output`. */
  name: string;
  /** JSON Schema for the final answer (already converted from Zod when needed). */
  schema: Record<string, unknown>;
  /** Strict schema adherence (OpenAI/OpenRouter only; ignored by Google). Defaults to true. */
  strict?: boolean;
  /** Optional description of what the format is for. */
  description?: string;
}

// ---------------------------------------------------------------------------
// Provider plumbing — unchanged API
// ---------------------------------------------------------------------------
/** Request controls passed from Agent to a provider implementation. */
export interface ProviderRequestOptions {
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  thinking?: ThinkingConfig;
  cache?: CacheOption;
  serviceTier?: ServiceTier;
  tools?: StandardToolDeclaration[];
  toolChoice?: "auto" | "none" | "required" | "validated" | { type: "function"; function: { name: string } };
  signal?: AbortSignal;
  sessionId?: string;
  /** What the built-in adapters keep this session's chain and routing state under (unset: `sessionId`). Set by the Agent; never sent. @internal */
  stateKey?: string;
  env?: Record<string, string>;
  maxRetries?: number;
  maxRetryDelayMs?: number;
  /** Normalized structured-output spec (see `normalizeStructuredOutput`). */
  output?: StructuredOutputSpec;
  /**
   * Google Interactions storage tier for the proactive chain-TTL gate
   * (free: 23h local gate; paid: 54d). Default `free` (safe). Display-only
   * cache behavior is unaffected; unknown values fall back to `free`.
   */
  googleTier?: "free" | "paid";
  /** Upper bound on generated tokens for one model call. */
  maxOutputTokens?: number;
  /** `fetch` implementation used for the provider request (defaults to global `fetch`). */
  fetch?: typeof fetch;
  /** The SDK prompts adapters put in a request (`AgentConfig.prompts`); defaults when unset. */
  prompts?: Pick<Prompts, "structuredOutput" | "toolBridge" | "mediaOmitted">;
  /** Per-request timeout in ms (set by the loop from `limits.requestTimeoutMs`; unset = none). */
  timeoutMs?: number;
  /** `false` leaves `stream_options` out of a generic OpenAI-compatible request (the `compat.no_stream_options` setting does the same for every call). */
  streamOptions?: boolean;
  /** `false` sends no session-affinity headers on a generic OpenAI-compatible request (the `compat.no_session_headers` setting does the same for every call). */
  sendSessionHeaders?: boolean;
  /** Base backoff delay in ms for provider retries (default 250). */
  retryBaseDelayMs?: number;
  /** Total time budget in ms for provider retries (default 30000). */
  retryBudgetMs?: number;
}

/** Auditable request/response wire payload captured in AgentResponse. */
export interface ProviderRawData {
  request: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: unknown;
  };
  response?: {
    status: number;
    statusText: string;
    headers: Record<string, string>;
    body: unknown;
    /** Streaming only: how many frames of the stream could not be read as JSON and were skipped. */
    badFrames?: number;
  };
}

/** Normalized single provider generation result. */
export interface ProviderGenerateResult {
  text: string;
  thinking?: string;
  thoughtSignature?: string;
  toolCalls?: ToolCallRecord[];
  usage: TokenUsage;
  finishReason?: string;
  responseId?: string;
  model: string;
  provider: ProviderId;
  raw: ProviderRawData;
  durationMs: number;
  /** Raw output steps for exact history replay (stored on the assistant message). */
  providerSteps?: ProviderSteps;
}

/** Provider contract implemented by native REST transports. */
export interface Provider {
  id: ProviderId;
  name: string;
  models: ModelSpec[];
  getModel(modelId: string): ModelSpec | undefined;
  generate(
    model: string | ModelSpec,
    context: ProviderContext,
    options?: ProviderRequestOptions
  ): Promise<ProviderGenerateResult>;
  stream(
    model: string | ModelSpec,
    context: ProviderContext,
    options?: ProviderRequestOptions
  ): AssistantMessageEventStream;
  /** True when this call may legitimately run far past the request timeouts (e.g. Google long decode); the loop then leaves timing to the adapter's own per-request timeouts. */
  isLongRunning?(model: string | ModelSpec, options?: ProviderRequestOptions): boolean;
  /** Makes pictures (one request, `request.count` of them at most). Only the adapters of providers with supported image models implement it; the request is already checked against the model's table entry. */
  generateImage?(
    modelId: string,
    request: ProviderImageRequest,
    options?: ProviderRequestOptions
  ): Promise<ProviderImageResult>;
  /** Makes one vector per item of `request.items` (in order). Only the adapters of providers with supported embedding models implement it; the request is already checked against the model's table entry and holds no more items than the model takes in one request. */
  embed?(
    modelId: string,
    request: ProviderEmbeddingRequest,
    options?: ProviderRequestOptions
  ): Promise<ProviderEmbeddingResult>;
  /** Answers the typed questions of `request` about its input (one answer per question). Only the adapters of providers with supported decision models implement it; the request is already checked against the model's table entry and holds no more questions than the model takes. */
  decide?(
    modelId: string,
    request: ProviderDecisionRequest,
    options?: ProviderRequestOptions
  ): Promise<ProviderDecisionResult>;
  /** Makes one video (a single request: for a provider that works in jobs, the adapter submits, polls until the job ends within `request.deadlineMs`, and downloads it). Only the adapters of providers with supported video models implement it; the request is already checked against the model's table entry. */
  generateVideo?(
    modelId: string,
    request: ProviderVideoRequest,
    options?: ProviderRequestOptions
  ): Promise<ProviderVideoResult>;
  /** Waits for a video job that already exists (one the caller's earlier call left running) and downloads it. Only providers that work in jobs implement it. */
  resumeVideo?(
    modelId: string,
    request: ProviderVideoResumeRequest,
    options?: ProviderRequestOptions
  ): Promise<ProviderVideoResult>;
}
