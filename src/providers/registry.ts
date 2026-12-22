import { ConfigError } from "../types/errors.ts";
import type { Provider, ProviderId, ModelSpec } from "../types/model.ts";
import type { ThinkingLevel } from "../types/core.ts";
import { OpenAICompatibleChatProvider } from "./openai-compat.ts";
import { getModelFromCatalog, getModelSource } from "../models/catalog.ts";
import { getShardModels } from "../models/catalog-cache.ts";
import { getEnv } from "../utils/env.ts";
import { baseUrlSetting } from "../config/settings.ts";
import { GoogleInteractionsProvider } from "./google.ts";
import { OpenRouterChatCompletionsProvider } from "./openrouter.ts";
import { OpenAIResponsesProvider } from "./openai.ts";
import { AnthropicMessagesProvider } from "./anthropic.ts";
import { assertModelAllowed } from "../config/models.ts";
import { canonicalProvider } from "../utils/provider-name.ts";

const providerRegistry = new Map<ProviderId, Provider>();

// Google + OpenAI + Anthropic + OpenRouter are served by dedicated native REST adapters
// (`./google.ts` Interactions, `./openai.ts` Responses, `./anthropic.ts` Messages,
// `./openrouter.ts` Chat Completions). Any other prefix is served by the generic native
// OpenAI-compatible Chat Completions adapter (`./openai-compat.ts`).
const googleProvider = new GoogleInteractionsProvider();
const openrouterProvider = new OpenRouterChatCompletionsProvider();
const openaiProvider = new OpenAIResponsesProvider();
const anthropicProvider = new AnthropicMessagesProvider();

providerRegistry.set("google", googleProvider);
providerRegistry.set("gemini", googleProvider);
providerRegistry.set("openrouter", openrouterProvider);
providerRegistry.set("openai", openaiProvider);
providerRegistry.set("anthropic", anthropicProvider);

// ---------------------------------------------------------------------------
// Unified multi-provider layer (all native REST, no SDK transport)
// Any `<prefix>/<model-id>` model works without code changes as long as
// `{PREFIX}_API_KEY` is set and the endpoint is in the `base_urls.<prefix>` setting. Examples:
//   "groq/llama-3.3-70b-versatile" + GROQ_API_KEY + base_urls.groq
//   "cerebras/gpt-oss-120b"        + CEREBRAS_API_KEY + base_urls.cerebras
//   "ollama/qwen2.5-coder"         + base_urls.ollama (key optional for local)
// ---------------------------------------------------------------------------
const FIRST_CLASS = new Set(["google", "gemini", "openrouter", "openai", "anthropic"]);
// The providers with their own adapter, by the name `canonicalProvider` gives them (`gemini` reads as `google`).
const NATIVE = new Set(["google", "openrouter", "openai", "anthropic"]);

/**
 * Normalizes a provider prefix for registry lookup and environment resolution.
 * @example `const prefix = normalizeProviderPrefix("  Groq/llama  ");`
 */
export function normalizeProviderPrefix(prefix: string): string {
  return prefix.trim().toLowerCase();
}

/**
 * Registers or retrieves the OpenAI-compatible provider of a custom prefix, created once with its `baseUrl` and `apiKey`
 * (both optional). The registry never changes a provider: options that differ from the existing one's throw.
 *
 * @example `const groq = ensureCustomProvider("groq", { baseUrl: "https://api.groq.com/openai/v1" });`
 */
export function ensureCustomProvider(
  prefix: string,
  opts?: { baseUrl?: string; apiKey?: string; name?: string }
): Provider {
  const id = normalizeProviderPrefix(prefix) as ProviderId;
  if (!id || id.includes("/")) {
    throw new ConfigError(
      `[Agent Accelerator] "${prefix.slice(0, 80)}" is not a provider prefix: it must be a name with no "/", such as "groq".`
    );
  }
  if (FIRST_CLASS.has(id.toLowerCase())) {
    if (opts?.baseUrl !== undefined || opts?.apiKey !== undefined) {
      throw new ConfigError(
        `[Agent Accelerator] Provider "${id}" is first-class and cannot be replaced with custom baseUrl/apiKey. Pass baseUrl/apiKey per-Agent instead.`
      );
    }
    const existing = providerRegistry.get(id);
    if (!existing) throw new ConfigError(`[Agent Accelerator] Provider "${id}" is not registered.`);
    return existing;
  }
  const existing = providerRegistry.get(id);
  if (existing) {
    const changed = existing instanceof OpenAICompatibleChatProvider ? existing.differentOption(opts ?? {}) : undefined;
    if (changed) {
      throw new ConfigError(
        `[Agent Accelerator] Provider "${id}" already exists with another ${changed} (or none: it is created when a model first names "${id}/..."); a provider never changes once created. Call ensureCustomProvider before any agent uses the prefix, set base_urls.${id} and ${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY, or pass baseUrl/apiKey to the Agent.`
      );
    }
    return existing;
  }
  const created = new OpenAICompatibleChatProvider(id, {
    baseUrl: opts?.baseUrl,
    apiKey: opts?.apiKey,
    name: opts?.name,
  });
  providerRegistry.set(id, created);
  return created;
}

/**
 * Retrieves a first-class provider or lazily creates a custom compatible provider.
 *
 * @example `const provider = getProvider("google");`
 */
export function getProvider(id: ProviderId | string): Provider {
  const key = String(id).trim() as ProviderId;
  const provider = providerRegistry.get(key);
  if (provider) return provider;
  if (!key) {
    throw new ConfigError(
      `Provider '' is not supported or not registered. Available first-support providers: google, openrouter, openai, anthropic — or any custom prefix via {PREFIX}_API_KEY + the base_urls.<prefix> setting.`
    );
  }
  // Unified layer: lazily create a native OpenAI-compatible provider for any custom prefix.
  return ensureCustomProvider(key);
}

/** Provider/model pair returned by resolveModel. */
interface ResolvedModel {
  provider: Provider;
  modelId: string;
  modelSpec?: ModelSpec;
}

/**
 * Resolves a model string (e.g. "google/model-id", "openai/gpt-5.5", "openrouter/scope/model:variant")
 * or ModelSpec into provider instance and model ID.
 */
/**
 * Resolves `provider/model`, catalog specs, scoped OpenRouter IDs, and custom prefixes.
 *
 * @example `const { provider, modelId } = resolveModel("openai/gpt-5.5");`
 */
export function resolveModel(model: string | ModelSpec): ResolvedModel {
  return resolveAgentModel(model, {});
}

// Local model servers that name models `name:tag`: a tagged model under one of these is never an OpenRouter id.
const LOCAL_PREFIXES: ReadonlySet<string> = new Set(["custom", "ollama", "lmstudio", "llamacpp", "vllm", "localai"]);

/** The address and keys a caller brings itself: they say a `prefix/model:tag` may name its own server. Internal. */
export interface OwnConnection {
  apiKey?: string;
  baseUrl?: string;
  env?: Record<string, string | undefined>;
}

// True when an unprefixed `scope/model:variant` is an OpenRouter id and not a tagged model of the caller's own server; in: resolveModelUnchecked, out: a boolean.
function isOpenRouterScope(modelStr: string, prefix: string, own: OwnConnection): boolean {
  if (LOCAL_PREFIXES.has(prefix) || own.baseUrl || baseUrlSetting(prefix)) return false;
  const envName = prefix.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  if ([`${envName}_API_KEY`, `${envName}_BASE_API_KEY`].some((name) => own.env?.[name] || getEnv(name))) return false;
  // A key alone may be an OpenRouter key written in code: it goes there only for a model OpenRouter really lists.
  if (!own.apiKey) return true;
  const listed = Object.hasOwn(getShardModels("openrouter") ?? {}, modelStr);
  return listed || getModelSource("openrouter", modelStr) === "override";
}

/** {@link resolveModel} for an Agent, which may bring its own address or key. Internal. */
export function resolveAgentModel(model: string | ModelSpec, own: OwnConnection): ResolvedModel {
  const resolved = resolveModelUnchecked(model, own);
  assertModelAllowed(resolved.provider.id, resolved.modelId); // the program's list (`setModels`), when it set one
  return resolved;
}

/** Same routing as {@link resolveModel} without the allowed-models check: for code that only needs to know WHERE a model goes (provider matching, early checks that report their own error). */
export function resolveModelUnchecked(model: string | ModelSpec, own: OwnConnection = {}): ResolvedModel {
  if (!model || (typeof model === "string" && !model.trim())) {
    throw new ConfigError(
      "[Agent Accelerator] No model specified. Pass 'model' in the Agent configuration, or set a default list with setModels() or a saved choice with setModel()."
    );
  }

  if (typeof model === "object" && model !== null && "provider" in model) {
    const provider = getProvider(model.provider);
    // Enrich with catalog if available
    const catalogSpec = getModelFromCatalog(model.provider, model.id);
    return {
      provider,
      modelId: model.id,
      modelSpec: catalogSpec || model,
    };
  }

  const modelStr = String(model).trim();

  // Try catalog first for any provider/model
  const tryCatalogLookup = (prov: string, mid: string): ModelSpec | undefined => {
    return (
      getModelFromCatalog(prov, mid) || getModelFromCatalog(prov.toLowerCase(), mid) || getModelFromCatalog(mid, mid)
    );
  };

  const hasCustomOpenAIBase = !!baseUrlSetting("openai");

  // Explicit prefix with slash — deterministic
  if (modelStr.includes("/")) {
    const parts = modelStr.split("/");
    const providerPrefix = canonicalProvider(parts[0] ?? ""); // `Gemini/x` and `OpenAI/x` route like `google/x` and `openai/x`
    const remainingModel = parts.slice(1).join("/");
    if (!providerPrefix || !remainingModel) {
      throw new ConfigError(
        `[Agent Accelerator] "${modelStr.slice(0, 80)}" is not a model name: write "provider/model", with both parts.`
      );
    }

    // 1. A first-class prefix always routes to its own adapter.
    if (NATIVE.has(providerPrefix)) {
      const p = getProvider(providerPrefix);
      const spec =
        p.getModel(remainingModel) ||
        getModelFromCatalog(providerPrefix, remainingModel) ||
        getModelFromCatalog(remainingModel, remainingModel);
      return { provider: p, modelId: remainingModel, modelSpec: spec as ModelSpec };
    }

    // 2. A scoped OpenRouter id without the prefix (`scope/model:variant`), unless the scope is the caller's own server.
    if (parts.length === 2 && modelStr.includes(":") && isOpenRouterScope(modelStr, providerPrefix, own)) {
      const p = getProvider("openrouter");
      const spec = p.getModel(modelStr) || tryCatalogLookup("openrouter", modelStr);
      return { provider: p, modelId: modelStr, modelSpec: spec as ModelSpec };
    }

    // 3. Any other prefix is an OpenAI-compatible endpoint (its base URL comes from the settings or the Agent).
    const custom = ensureCustomProvider(providerPrefix);
    const spec =
      custom.getModel(remainingModel) ||
      custom.getModel(modelStr) ||
      tryCatalogLookup(providerPrefix, remainingModel) ||
      tryCatalogLookup(providerPrefix, modelStr) ||
      getModelFromCatalog(remainingModel, remainingModel);
    return { provider: custom, modelId: remainingModel, modelSpec: spec as ModelSpec };
  }

  // When the `base_urls.openai` setting is set: trust the program completely
  if (hasCustomOpenAIBase) {
    const p = getProvider("openai");
    const spec = p.getModel(modelStr) || getModelFromCatalog(modelStr, modelStr);
    return { provider: p, modelId: modelStr, modelSpec: spec as ModelSpec };
  }

  // No slash — try catalog with internal provider priority
  const prioritized =
    tryCatalogLookup("google", modelStr) ||
    tryCatalogLookup("openai", modelStr) ||
    tryCatalogLookup("anthropic", modelStr) ||
    tryCatalogLookup("openrouter", modelStr) ||
    getModelFromCatalog(modelStr, modelStr);
  if (prioritized) {
    const internalProvider = getProvider(prioritized.provider);
    return { provider: internalProvider, modelId: prioritized.id, modelSpec: prioritized };
  }

  // Fallback to openrouter
  const p = getProvider("openrouter");
  return { provider: p, modelId: modelStr, modelSpec: p.getModel(modelStr) };
}

/** Options of the `ModelProvider` helpers (the third argument). */
export interface ModelProviderConfig {
  /** Reasoning level this model runs with unless the Agent sets `thinking`. */
  thinking?: ThinkingLevel;
  /** The provider endpoint; omitted: the provider's default (a custom prefix has none). */
  baseUrl?: string;
}

/** Serializable model/provider selection returned by ModelProvider helpers. */
export interface ModelProviderInstance {
  model: string;
  apiKey?: string;
  baseUrl?: string;
  thinking?: ThinkingLevel;
}

// Puts `provider/` in front of a model id unless the id already starts with that provider in any spelling (`Google/`, `gemini/`); in: the ModelProvider helpers, out: `provider/id`.
function withProvider(provider: string, model: string): string {
  const id = model.trim();
  const slash = id.indexOf("/");
  const named = slash > 0 && canonicalProvider(id.slice(0, slash)) === provider;
  return `${provider}/${named ? id.slice(slash + 1) : id}`;
}

// Builds one helper result from a full `provider/id` and the helper's arguments; in: the ModelProvider helpers, out: a ModelProviderInstance.
function instance(
  model: string,
  apiKey: string | undefined,
  options: ModelProviderConfig | undefined
): ModelProviderInstance {
  return { model, apiKey, baseUrl: options?.baseUrl, thinking: options?.thinking };
}

/**
 * Provider/model builder helpers: each returns a `ModelProviderInstance` to pass as `model`.
 *
 * @example `new Agent({ model: ModelProvider.GoogleGenAI("gemini-3.5-flash-lite") })`
 */
export const ModelProvider: {
  GoogleGenAI(model: string, apiKey?: string, options?: ModelProviderConfig): ModelProviderInstance;
  OpenRouter(model: string, apiKey?: string, options?: ModelProviderConfig): ModelProviderInstance;
  OpenAI(model: string, apiKey?: string, options?: ModelProviderConfig): ModelProviderInstance;
  Anthropic(model: string, apiKey?: string, options?: ModelProviderConfig): ModelProviderInstance;
  OpenAICompatible(model: string, apiKey?: string, options?: ModelProviderConfig): ModelProviderInstance;
} = {
  /** Builds a Google AI Studio model selection. @example `ModelProvider.GoogleGenAI("gemini-3.5-flash-lite")` */
  GoogleGenAI(model, apiKey, options) {
    return instance(withProvider("google", model), apiKey, options);
  },

  /** Builds an OpenRouter model selection. @example `ModelProvider.OpenRouter("openai/gpt-5.5")` */
  OpenRouter(model, apiKey, options) {
    return instance(withProvider("openrouter", model), apiKey, options);
  },

  /** Builds an OpenAI model selection. @example `ModelProvider.OpenAI("gpt-5.5")` */
  OpenAI(model, apiKey, options) {
    return instance(withProvider("openai", model), apiKey, options);
  },

  /** Builds an Anthropic model selection. @example `ModelProvider.Anthropic("claude-sonnet-5-5")` */
  Anthropic(model, apiKey, options) {
    return instance(withProvider("anthropic", model), apiKey, options);
  },

  /** Builds an OpenAI-compatible model selection (`prefix/model`; a bare id gets `custom/`). @example `ModelProvider.OpenAICompatible("ollama/qwen2.5-coder")` */
  OpenAICompatible(model, apiKey, options) {
    return instance(model.includes("/") ? model : `custom/${model}`, apiKey, options);
  },
};
