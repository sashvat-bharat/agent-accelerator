/**
 * Model catalog: the single source of truth (models.dev) for context limits, prices, modalities and reasoning options.
 * The data is cached as one small file per provider, `<home>/catalog/<provider>/models.json` (or the `catalog_cache_dir` setting), with a
 * 12 hour TTL, refreshed in the background and read lazily, one provider at a time (see `catalog-cache.ts` and
 * `catalog-shards.ts`). `GOOGLE_MODELS`, `OPENAI_MODELS`, `ANTHROPIC_MODELS` and `OPENROUTER_MODELS` are lazy views of it.
 */

import { getShardModels as getRawShardModels, registerCatalogUpdateListener } from "./catalog-cache.ts";
import { allowedIds, onModelsChange } from "../config/models.ts";
import { CATALOG_PROVIDERS } from "./catalog-shards.ts";
import type {
  ModelSpec,
  ProviderId,
  ModelLimit,
  ModelCost,
  ModelModalities,
  RawModelData,
  ReasoningOption,
} from "../types/model.ts";

// A models.dev entry as the cache hands it out: every field may be missing.
type RawEntry = Partial<RawModelData>;
import type { ThinkingLevel } from "../types/core.ts";
import { ConfigError, ValidationError } from "../types/errors.ts";

// ---------------------------------------------------------------------------
// Provider aliases — maps our internal ids to models.dev keys
// battle-tested: google covers vertex variants
// ---------------------------------------------------------------------------
const PROVIDER_ALIASES: Record<string, string[]> = {
  google: ["google"],
  openrouter: ["openrouter"],
  openai: ["openai"],
  anthropic: ["anthropic"],
};

// Verified modality corrections — models.dev lags on some inputs (e.g. gpt-4o
// accepts audio). Keyed `provider/model`, merged over upstream data so
// `npm run update-models` never wipes them. Add entries here, not in the JSON.
const MODALITY_OVERRIDES: Record<string, { input?: string[]; output?: string[] }> = {
  // Empty for now: the catalog only keeps the newest series (gemini-3+, gpt-5+, claude-5+), which models.dev lists correctly.
};

// Applies the verified modality corrections over the catalog's input/output lists; in: mapModelSpec, out: ModelModalities.
function applyModalityOverrides(provider: string, modelId: string, base: ModelModalities): ModelModalities {
  const hit =
    MODALITY_OVERRIDES[`${provider}/${modelId}`] ??
    MODALITY_OVERRIDES[`${provider}/${normalizeModelIdForLookup(modelId)}`];
  if (!hit) return base;
  return {
    input: (hit.input ?? base.input) as ModelModalities["input"],
    output: (hit.output ?? base.output) as ModelModalities["output"],
  };
}

/**
 * Whether a lookup may fall back to the GLOBAL model index (any provider's
 * entry with that id). Allowed for first-class providers and for explicit
 * bare-id searches (`getModelFromCatalog(id, id)`). Denied for custom
 * prefixes (`ollama/gpt-oss-20b`): a self-hosted model must not inherit the
 * price, modalities or reasoning flags of an unrelated hosted model that
 * happens to share its id: unknown stays unknown.
 */
function allowsGlobalFallback(providerInput: string, modelIdInput: string): boolean {
  const p = providerInput.toLowerCase();
  return p in PROVIDER_ALIASES || p === "gemini" || p === modelIdInput.trim().toLowerCase();
}

// Drops a leading `provider/` scope from a model id; in: the lookups, out: the bare id.
function normalizeModelIdForLookup(modelId: string): string {
  if (modelId.includes("/")) {
    const parts = modelId.split("/");
    return parts.slice(1).join("/");
  }
  return modelId;
}

// ---------------------------------------------------------------------------
// Internal cache — battle-tested: avoid repeated global scans (7487 models)
// Bound lookupCache to 1000 entries LRU: evict oldest on overflow.
// ---------------------------------------------------------------------------
const lookupCache = new Map<string, ModelSpec | undefined>();
const filteredShards = new Map<string, Record<string, RawEntry> | undefined>();

// The models of one provider as the catalog shows them: the shard, narrowed to the program's allowed list when it set one (`setModels`). Read-time only: the cache files are never rewritten, because several processes may share a home; in: every lookup here, out: id -> entry.
function getShardModels(provider: string): Record<string, RawEntry> | undefined {
  const raw = getRawShardModels(provider) as Record<string, RawEntry> | undefined;
  const allowed = raw ? allowedIds(provider) : undefined;
  if (!raw || !allowed) return raw;
  if (!filteredShards.has(provider)) {
    filteredShards.set(
      provider,
      Object.fromEntries(Object.entries(raw).filter(([key, m]) => allowed.has(key) || allowed.has(String(m?.id))))
    );
  }
  return filteredShards.get(provider);
}
const providerModelsCache = new Map<string, ModelSpec[]>();

/** Bounded LRU set for lookupCache: keeps at most 1000 entries. */
function setLookupCache(key: string, value: ModelSpec | undefined): void {
  if (lookupCache.has(key)) lookupCache.delete(key);
  else if (lookupCache.size >= 1000) {
    const oldest = lookupCache.keys().next();
    if (!oldest.done) lookupCache.delete(oldest.value);
  }
  lookupCache.set(key, value);
}

// Custom-registered models: checked first in getModelFromCatalog.
const customModelRegistry = new Map<string, ModelSpec>();

// Case-insensitive key of a registered custom model; in: registerModel and lookups, out: a string.
function customRegistryKey(provider: string, modelId: string): string {
  return `${provider.toLowerCase()}::${modelId.toLowerCase()}`;
}

/**
 * Registers a custom model spec that takes precedence over the catalog.
 * Stored in a separate map, checked first in `getModelFromCatalog`.
 */
export function registerModel(spec: ModelSpec): void {
  if (!spec || typeof spec.id !== "string" || typeof spec.provider !== "string") {
    throw new ValidationError("[Agent Accelerator] registerModel requires spec.id and spec.provider strings");
  }
  customModelRegistry.set(customRegistryKey(String(spec.provider), String(spec.id)), { ...spec });
  // Invalidate derived caches so the custom model is visible immediately.
  lookupCache.clear();
  providerModelsCache.clear();
  globalIndex = null;
}

/** Clears custom-registered models (primarily for tests). */
export function clearCustomModels(): void {
  customModelRegistry.clear();
  lookupCache.clear();
  providerModelsCache.clear();
  globalIndex = null;
}

/**
 * Returns where a model resolves from without touching frozen types:
 * `"override"` for custom-registered models and catalog models that MODALITY_OVERRIDES corrects,
 * `"catalog"` for plain catalog hits, `"unknown"` when unresolvable (a correction alone makes no model).
 */
export function getModelSource(provider: string, modelId: string): "catalog" | "override" | "unknown" {
  const p = String(provider ?? "").toLowerCase();
  const m = String(modelId ?? "");
  const norm = normalizeModelIdForLookup(m);
  if (customModelRegistry.has(customRegistryKey(p, m)) || customModelRegistry.has(customRegistryKey(p, norm))) {
    return "override";
  }
  if (!getModelFromCatalog(provider, modelId)) return "unknown";
  return MODALITY_OVERRIDES[`${p}/${m}`] !== undefined || MODALITY_OVERRIDES[`${p}/${norm}`] !== undefined
    ? "override"
    : "catalog";
}

// Derives capability flags (thinking, caching, tools, structured output, modalities) from a raw catalog entry; in: mapModelSpec, out: ModelCapabilities.
function mapCapabilities(
  raw: RawEntry,
  cost: ModelCost,
  reasoning: boolean,
  toolCall: boolean,
  modalities: ModelModalities
) {
  return {
    supportsThinking: reasoning,
    supportsThinkingLevel: !!raw.reasoning_options,
    supportsThinkingBudget:
      Array.isArray(raw.reasoning_options) && raw.reasoning_options.some((o) => o.type === "budget_tokens"),
    supportsImplicitCaching: cost.cache_read !== undefined || cost.cache_write !== undefined,
    supportsLongCacheRetention: cost.cache_read !== undefined,
    supportsExplicitCaching: cost.cache_read !== undefined,
    supportsParallelToolCalls: toolCall,
    supportsStreaming: true,
    supportsStructuredOutput: raw.structured_output === undefined ? true : !!raw.structured_output,
    supportsReasoningToggle:
      Array.isArray(raw.reasoning_options) && raw.reasoning_options.some((o) => o.type === "toggle"),
    supportsReasoningEffort:
      Array.isArray(raw.reasoning_options) && raw.reasoning_options.some((o) => o.type === "effort"),
    modalities: [...(modalities.input || []), ...(modalities.output || [])].filter((v, i, a) => a.indexOf(v) === i),
  };
}

// Turns a raw models.dev entry into a ModelSpec with limits, cost, pricing and capabilities; in: the lookups, out: a ModelSpec.
function mapModelSpec(provider: string, modelId: string, raw: RawEntry): ModelSpec {
  const limit: ModelLimit = raw.limit || { context: 128000, output: 8192 };
  const cost: ModelCost = raw.cost || {};
  const modalities: ModelModalities = applyModalityOverrides(
    provider,
    modelId,
    raw.modalities || { input: ["text"], output: ["text"] }
  );
  const reasoning = !!raw.reasoning;
  const toolCall = !!raw.tool_call;

  // Ensure limit.context / limit.output exist
  const contextWindow = limit.context ?? limit.input ?? 128000;
  const maxOutputTokens = limit.output ?? 8192;

  const mergedLimit: ModelLimit = Object.assign({ context: contextWindow, output: maxOutputTokens }, limit);
  return {
    id: raw.id || modelId,
    provider: provider as ProviderId,
    name: raw.name || modelId,
    description: raw.description,
    family: raw.family,
    api: raw.provider?.api || raw.api,
    contextWindow,
    maxOutputTokens,
    // Battle-tested full fields
    limit: mergedLimit,
    cost,
    modalities,
    reasoning: raw.reasoning,
    reasoning_options: raw.reasoning_options,
    tool_call: raw.tool_call,
    attachment: raw.attachment,
    knowledge: raw.knowledge,
    release_date: raw.release_date,
    last_updated: raw.last_updated,
    capabilities: mapCapabilities(raw, cost, reasoning, toolCall, modalities),
    pricing: {
      inputPerMillion: cost.input,
      outputPerMillion: cost.output,
      cacheReadPerMillion: cost.cache_read,
      cacheWritePerMillion: cost.cache_write,
      inputAudioPerMillion: cost.input_audio,
    },
    raw: raw as RawModelData,
  };
}

interface IndexEntry {
  provider: ProviderId;
  key: string;
  raw: RawEntry;
}

let globalIndex: Map<string, IndexEntry> | null = null;

// The lazily built id-to-entry index across all providers, used only for first-class or bare-id fallbacks; in: getModelFromCatalog, out: the index.
function getGlobalIndex(): Map<string, IndexEntry> {
  if (globalIndex) return globalIndex;
  globalIndex = new Map();
  for (const p of CATALOG_PROVIDERS) {
    const models = getShardModels(p);
    if (!models) continue;
    for (const [key, raw] of Object.entries(models)) {
      const entry: IndexEntry = { provider: p as ProviderId, key, raw };
      const lowerKey = key.toLowerCase();
      if (!globalIndex.has(lowerKey)) globalIndex.set(lowerKey, entry);
      const stripped = normalizeModelIdForLookup(key).toLowerCase();
      if (!globalIndex.has(stripped)) globalIndex.set(stripped, entry);
      const withSlash = `${p}/${stripped}`.toLowerCase();
      if (!globalIndex.has(withSlash)) globalIndex.set(withSlash, entry);
    }
  }
  return globalIndex;
}

// ---------------------------------------------------------------------------
// Public: getModelFromCatalog — battle-tested, cached, alias-aware
// ---------------------------------------------------------------------------
/**
 * Looks up one model using provider aliases, normalized IDs, and the global catalog index.
 *
 * @example `const model = getModelFromCatalog("google", "gemini-3.5-flash-lite");`
 */
export function getModelFromCatalog(providerInput: string, modelIdInput: string): ModelSpec | undefined {
  const cacheKey = `${providerInput}::${modelIdInput}`;
  if (lookupCache.has(cacheKey)) return lookupCache.get(cacheKey);

  const provider = providerInput.toLowerCase();
  const modelId = modelIdInput.trim();
  let result: ModelSpec | undefined;

  // Custom-registered models win over the catalog.
  const customHit =
    customModelRegistry.get(customRegistryKey(provider, modelId)) ??
    customModelRegistry.get(customRegistryKey(provider, normalizeModelIdForLookup(modelId)));
  if (customHit) {
    result = { ...customHit };
    setLookupCache(cacheKey, result);
    return result;
  }

  const aliasProviders = PROVIDER_ALIASES[provider] || [provider];
  const tryProviders = [
    ...new Set([...aliasProviders, provider, provider.replace("-zen", ""), provider.replace("-go", "")]),
  ];

  for (const p of tryProviders) {
    const models = getShardModels(p);
    if (!models) continue;
    const candidates = [
      modelId,
      normalizeModelIdForLookup(modelId),
      `${p}/${normalizeModelIdForLookup(modelId)}`,
      `${p}/${modelId}`,
    ];
    for (const cand of candidates) {
      const raw = models[cand];
      if (raw) {
        result = mapModelSpec(p as ProviderId, cand, raw);
        setLookupCache(cacheKey, result);
        return result;
      }
    }
    // Tightened fuzzy match — exact, `endsWith("/"+modelId)` boundary,
    // or normalized equality. The old loose `modelId.endsWith(key)` is removed
    // (e.g. "gpt-4o-mini-extra" must not match "mini").
    for (const [key, raw] of Object.entries(models)) {
      if (
        key === modelId ||
        key.endsWith(`/${modelId}`) ||
        normalizeModelIdForLookup(key) === normalizeModelIdForLookup(modelId)
      ) {
        result = mapModelSpec(p as ProviderId, key, raw);
        setLookupCache(cacheKey, result);
        return result;
      }
    }
  }

  // Global O(1) fallback via indexed catalog (first-class providers / bare ids only)
  if (!allowsGlobalFallback(providerInput, modelId)) {
    setLookupCache(cacheKey, undefined);
    return undefined;
  }
  const index = getGlobalIndex();
  const lowerModelId = modelId.toLowerCase();
  const strippedLower = normalizeModelIdForLookup(modelId).toLowerCase();
  const hit = index.get(lowerModelId) || index.get(strippedLower);
  if (hit) {
    result = mapModelSpec(hit.provider, hit.key, hit.raw);
    setLookupCache(cacheKey, result);
    return result;
  }

  setLookupCache(cacheKey, undefined);
  return undefined;
}

/** Thinking capabilities and allowed levels for a catalog model. */
interface ModelThinkingInfo {
  supportsThinking: boolean;
  reasoningOptions?: ReasoningOption[];
  allowedLevels: string[];
  supportsDisable: boolean;
  description: string;
}

/**
 * Returns reasoning support and permitted ThinkingLevel values for a model.
 *
 * @example `const info = getModelThinkingInfo("google", "gemini-3.5-flash-lite");`
 */
export function getModelThinkingInfo(provider: string, modelId: string): ModelThinkingInfo {
  const spec =
    getModelFromCatalog(provider, modelId) ||
    (allowsGlobalFallback(provider, modelId) ? getModelFromCatalog(modelId, modelId) : undefined);
  if (!spec) {
    return {
      supportsThinking: true,
      allowedLevels: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "dynamic"],
      supportsDisable: true,
      description: "Model not found in catalog; generic thinking levels allowed.",
    };
  }

  const supportsThinking = !!spec.reasoning || spec.capabilities.supportsThinking;
  const reasoningOptions = spec.reasoning_options || [];

  if (!supportsThinking) {
    return {
      supportsThinking: false,
      reasoningOptions: [],
      allowedLevels: ["none"],
      supportsDisable: true,
      description: `Model "${spec.id}" does not support thinking/reasoning.`,
    };
  }

  // Model supports thinking — inspect reasoning_options from models.dev.json
  const effortOpt = reasoningOptions.find((o) => o.type === "effort");
  const toggleOpt = reasoningOptions.find((o) => o.type === "toggle");
  const budgetOpt = reasoningOptions.find((o) => o.type === "budget_tokens");

  const allowed = new Set<string>();

  if (effortOpt && Array.isArray(effortOpt.values) && effortOpt.values.length > 0) {
    for (const val of effortOpt.values) {
      allowed.add(String(val).toLowerCase());
    }
  }

  if (toggleOpt) {
    allowed.add("none");
    allowed.add("low");
    allowed.add("medium");
    allowed.add("high");
    allowed.add("dynamic");
    allowed.add("minimal");
  }

  if (budgetOpt) {
    if (budgetOpt.min === undefined || budgetOpt.min <= 0) {
      allowed.add("none");
    }
    allowed.add("dynamic");
    allowed.add("minimal");
    allowed.add("low");
    allowed.add("medium");
    allowed.add("high");
    allowed.add("xhigh");
    allowed.add("max");
  }

  // Fixed reasoning model (no reasoning_options) e.g. DeepSeek-R1, QwQ-32B
  if (reasoningOptions.length === 0) {
    return {
      supportsThinking: true,
      reasoningOptions: [],
      allowedLevels: [],
      supportsDisable: false,
      description: `Model "${spec.id}" is a fixed-reasoning model and does not support configurable thinking levels.`,
    };
  }

  // "dynamic" means server default (the level is omitted from the request),
  // so it is expressible on every configurable thinking model regardless of
  // which concrete effort/toggle/budget options the catalog lists.
  allowed.add("dynamic");

  const allowedLevels = Array.from(allowed);
  const supportsDisable =
    allowed.has("none") || !!toggleOpt || Boolean(budgetOpt && (budgetOpt.min === undefined || budgetOpt.min <= 0));

  return {
    supportsThinking: true,
    reasoningOptions,
    allowedLevels,
    supportsDisable,
    description: `Supported thinking levels for "${spec.id}": [${allowedLevels.map((l) => `"${l}"`).join(", ")}]`,
  };
}

/** Thrown when a requested ThinkingLevel is unsupported by the selected model: a `ConfigError` (one line, never retried) with `allowedLevels`. */
export class ThinkingLevelError extends ConfigError {
  readonly provider: string;
  readonly modelId: string;
  readonly requestedLevel: string;
  readonly allowedLevels: string[];
  readonly supportsThinking: boolean;

  /**
   * Creates a descriptive validation error for an unsupported thinking level.
   *
   * @param opts Provider/model, requested level, supported levels, and remedy.
   */
  constructor(opts: {
    provider: string;
    modelId: string;
    requestedLevel: string;
    allowedLevels: string[];
    supportsThinking: boolean;
    reason: string;
    remedy?: string;
  }) {
    const allowed =
      opts.allowedLevels.length > 0 ? ` Allowed levels: ${opts.allowedLevels.map((l) => `"${l}"`).join(", ")}.` : "";
    const remedy = opts.remedy ? ` How to fix: ${opts.remedy}` : "";
    super(
      `[Agent Accelerator] Thinking level "${opts.requestedLevel}" does not fit "${opts.provider}/${opts.modelId}": ${opts.reason}${allowed}${remedy}`,
      { provider: opts.provider, model: opts.modelId }
    );
    this.name = "ThinkingLevelError";
    this.provider = opts.provider;
    this.modelId = opts.modelId;
    this.requestedLevel = opts.requestedLevel;
    this.allowedLevels = opts.allowedLevels;
    this.supportsThinking = opts.supportsThinking;
  }
}

/**
 * Validates a ThinkingLevel against catalog metadata and throws ThinkingLevelError on mismatch.
 *
 * @example `validateModelThinking("google", "gemini-3.5-flash-lite", "medium");`
 */
export function validateModelThinking(
  provider: string,
  modelId: string,
  requestedLevel?: ThinkingLevel | string
): void {
  if (!requestedLevel) return;
  const level = String(requestedLevel).toLowerCase().trim();
  const info = getModelThinkingInfo(provider, modelId);

  if (!info.supportsThinking) {
    if (level !== "none") {
      throw new ThinkingLevelError({
        provider,
        modelId,
        requestedLevel: String(requestedLevel),
        allowedLevels: [],
        supportsThinking: false,
        reason: `Model "${modelId}" does not support thinking/reasoning.`,
        remedy: `Omit thinkingLevel or set thinkingLevel: "none".`,
      });
    }
    return;
  }

  // Fixed reasoning model
  if (info.allowedLevels.length === 0) {
    if (level === "none") {
      throw new ThinkingLevelError({
        provider,
        modelId,
        requestedLevel: String(requestedLevel),
        allowedLevels: [],
        supportsThinking: true,
        reason: `Model "${modelId}" is a fixed-reasoning model and cannot have thinking disabled ("none").`,
        remedy: `Omit thinkingLevel to use the model's default reasoning.`,
      });
    }
    return;
  }

  // If user requested "none" on a model that does not allow disabling
  if (level === "none" && !info.supportsDisable) {
    throw new ThinkingLevelError({
      provider,
      modelId,
      requestedLevel: String(requestedLevel),
      allowedLevels: info.allowedLevels,
      supportsThinking: true,
      reason: `Model "${modelId}" requires thinking and does not support disabling it ("none").`,
      remedy: `Set thinkingLevel to one of: ${info.allowedLevels.map((l) => `"${l}"`).join(" | ")}, or omit thinkingLevel to use the model default.`,
    });
  }

  // If level is not in allowed levels
  if (!info.allowedLevels.includes(level)) {
    throw new ThinkingLevelError({
      provider,
      modelId,
      requestedLevel: String(requestedLevel),
      allowedLevels: info.allowedLevels,
      supportsThinking: true,
      reason: `Invalid thinking level "${requestedLevel}" for model "${modelId}".`,
      remedy: `Set thinkingLevel to one of: ${info.allowedLevels.map((l) => `"${l}"`).join(" | ")}, or omit thinkingLevel to use the model default.`,
    });
  }
}

// ---------------------------------------------------------------------------
// getModelsForProvider — battle-tested view for BaseProvider.models
// Total context length now comes from catalog, not stale hardcoded file.
// ---------------------------------------------------------------------------
/**
 * Returns normalized catalog specs for a provider and its configured aliases.
 *
 * @example `const googleModels = getModelsForProvider("google");`
 */
export function getModelsForProvider(provider: string): ModelSpec[] {
  if (providerModelsCache.has(provider)) return [...providerModelsCache.get(provider)!];
  const aliases = PROVIDER_ALIASES[provider] || [provider];
  const seen = new Set<string>();
  const out: ModelSpec[] = [];
  // Custom-registered models first: a `registerModel` override of a catalog model is what lookups return, so it is what the list shows.
  for (const spec of customModelRegistry.values()) {
    if (aliases.includes(String(spec.provider)) || String(spec.provider) === provider) {
      if (!seen.has(spec.id)) {
        seen.add(spec.id);
        out.push({ ...spec });
      }
    }
  }
  for (const alias of aliases) {
    const models = getShardModels(alias);
    if (!models) continue;
    for (const [key, raw] of Object.entries(models)) {
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(mapModelSpec(alias as ProviderId, key, raw));
    }
  }
  // Also include our internal provider id mapping
  // Return copies — cache the canonical array, hand out a fresh copy.
  providerModelsCache.set(provider, out);
  return [...out];
}

// A model list that reads its provider's shard on first use and follows catalog changes: every array operation is forwarded to the cached list, so importing the SDK loads no model data.
function lazyModelList(provider: string): ModelSpec[] {
  const list = (): ModelSpec[] => {
    const cached = providerModelsCache.get(provider);
    if (cached) return cached;
    getModelsForProvider(provider); // fills the cache
    return providerModelsCache.get(provider) ?? [];
  };
  return new Proxy([] as ModelSpec[], {
    get: (_t, key) => {
      // why: a Proxy needs a plain-object target type; the list itself is only read through it.
      const target = list() as unknown as Record<PropertyKey, unknown>;
      const value = target[key];
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
    has: (_t, key) => key in list(),
    ownKeys: () => Reflect.ownKeys(list()),
    getOwnPropertyDescriptor: (_t, key) => {
      const d = Reflect.getOwnPropertyDescriptor(list(), key);
      return d ? { ...d, configurable: true } : undefined;
    },
    getPrototypeOf: () => Array.prototype,
  });
}

/** Google models of the catalog (gemini-3 and newer); read from disk on first use. */
export const GOOGLE_MODELS: ModelSpec[] = lazyModelList("google");
/** OpenAI models of the catalog (gpt-5 and newer); read from disk on first use. */
export const OPENAI_MODELS: ModelSpec[] = lazyModelList("openai");
/** Anthropic models of the catalog (claude 5 and newer); read from disk on first use. */
export const ANTHROPIC_MODELS: ModelSpec[] = lazyModelList("anthropic");
/** OpenRouter models of the catalog (text output only); read from disk on first use. */
export const OPENROUTER_MODELS: ModelSpec[] = lazyModelList("openrouter");

// Drops every derived cache whenever the catalog changes (the lazy `*_MODELS` lists rebuild on their next use)
const dropDerivedCaches = (): void => {
  lookupCache.clear();
  providerModelsCache.clear();
  filteredShards.clear();
  globalIndex = null;
};
registerCatalogUpdateListener(dropDerivedCaches);
onModelsChange(dropDerivedCaches); // a new or cleared allowed list changes what the catalog shows

// Re-export cache management utilities
export {
  refreshModelCatalog,
  ensureModelCatalogFresh,
  getCatalogStatus,
  setCatalogTTL,
  getCatalogTTL,
  getCacheDir,
  getCacheFilePath,
  isValidCatalogPayload,
  DEFAULT_CATALOG_TTL_MS,
  type CatalogStatus,
  type RefreshCatalogOptions,
} from "./catalog-cache.ts";

/**
 * True when the model can enforce `response_format`/`text.format` natively.
 * Unknown models (custom endpoints, dynamic routers) count as capable —
 * the provider verdict stands, matching `assertModalitiesSupported`.
 * Models with catalog `structured_output: false` return false so callers can
 * emulate via prompt instruction + client validation instead of 400ing.
 *
 * @example `modelSupportsStructuredOutput("openrouter", "inclusionai/ling-3.0-flash-sante:free")`
 */
export function modelSupportsStructuredOutput(provider: string, modelId: string): boolean {
  try {
    const spec = getModelFromCatalog(provider, modelId);
    if (!spec) return true;
    if (typeof spec.capabilities?.supportsStructuredOutput === "boolean") {
      return spec.capabilities.supportsStructuredOutput;
    }
    const raw = (spec as { raw?: { structured_output?: unknown } }).raw;
    if (raw && typeof raw.structured_output === "boolean") return raw.structured_output;
    return true;
  } catch {
    return true;
  }
}

/**
 * Permissive placeholder so custom endpoints never fail preflight:
 * allows every ThinkingLevel (none -> max + dynamic).
 * @example `const spec = createGenericModelSpec("groq", "llama-3.3-70b-versatile");`
 */
export function createGenericModelSpec(provider: string, modelId: string): ModelSpec {
  const clean = modelId.includes("/") ? modelId.split("/").slice(1).join("/") : modelId;
  return {
    id: clean,
    provider: provider as ProviderId,
    name: clean,
    contextWindow: 128000,
    maxOutputTokens: 8192,
    limit: { context: 128000, output: 8192 },
    cost: {},
    modalities: { input: ["text"], output: ["text"] },
    reasoning: true,
    reasoning_options: [
      { type: "toggle" },
      { type: "effort", values: ["minimal", "low", "medium", "high", "xhigh", "max"] },
      { type: "budget_tokens", min: 0, max: 128000 },
    ],
    tool_call: true,
    capabilities: {
      supportsThinking: true,
      supportsThinkingLevel: true,
      supportsThinkingBudget: true,
      supportsReasoningToggle: true,
      supportsReasoningEffort: true,
      supportsImplicitCaching: true,
      supportsExplicitCaching: false,
      supportsLongCacheRetention: false,
      supportsParallelToolCalls: true,
      supportsStreaming: true,
      supportsStructuredOutput: true,
      modalities: ["text"],
    },
    pricing: {},
  };
}
