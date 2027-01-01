/**
 * The developer's list of allowed models, set in code. A harness developer embeds the `models.json` text in the program
 * (`import models from "./models.json"`) and hands it to `setModels`; the SDK never reads it from disk, so an end user
 * cannot change it by editing a file in their home folder. (A guardrail inside the program, not a security wall: code
 * that runs in the same process can still call `setModels`.)
 *
 * Shape (exact; unknown keys are refused):
 * `{ "default": { "model": "google/gemini-4-argon", "sub_agent_model": "google/gemini-4-argon" },
 *    "providers": { "google": { "models": ["gemini-4-argon"] }, "openrouter": { "models": ["meta/muse-ember"] } } }`
 * Models sit under their provider WITHOUT the `provider/` prefix (OpenRouter ids keep their own slash); the SDK joins them
 * into `provider/model`. The two defaults are full `provider/model` strings and must be in the list.
 */
import { ConfigError, ModelNotAllowedError } from "../types/errors.ts";
import { deepFreeze, isRecord } from "../utils/guards.ts";
import { canonicalModelId, canonicalProvider } from "../utils/provider-name.ts";
import { checkCompactionPercent, checkContextWindow, parseCompactionTokens } from "./compaction.ts";
import { currentUserFile, saveUserFile, warnOnce } from "./user-file.ts";

/** One allowed model: its provider, its id inside that provider, the full `provider/id` string, and optional compaction overrides. */
export interface ModelOption {
  readonly provider: string;
  readonly id: string;
  readonly model: string;
  readonly compactionAtPercent?: number;
  readonly compactionAt?: number;
  readonly contextWindow?: number;
}

/** What `listModels()` returns: the defaults and every allowed model, frozen. */
export interface ModelList {
  readonly default: {
    readonly model: string;
    readonly sub_agent_model: string;
    readonly compaction_model?: string;
  };
  readonly models: readonly ModelOption[];
}

const TOP_KEYS = ["default", "providers"];
const DEFAULT_KEYS = ["model", "sub_agent_model", "compaction_model"];
const REQUIRED_DEFAULT_KEYS = ["model", "sub_agent_model"];
const MODEL_ENTRY_KEYS = ["id", "compaction_at_percent", "compaction_at", "context_window"];

// Names the keys of `obj` that are not in `allowed`; in: the validators, out: problem lines.
function unknownKeys(where: string, obj: Record<string, unknown>, allowed: string[]): string[] {
  return Object.keys(obj)
    .filter((k) => !allowed.includes(k))
    .map((k) => `${where}: unknown key "${k}" (allowed: ${allowed.join(", ")}).`);
}

/**
 * Checks a `models.json` value and turns it into a frozen {@link ModelList}. Pure: no state, no disk. Throws ONE
 * `ConfigError` that lists every problem: wrong shape, unknown keys, a provider with no models, an empty, duplicate,
 * wildcard or `provider/`-prefixed model, and a default that is not in the list.
 */
export function parseModels(json: unknown): ModelList {
  const problems: string[] = [];
  const options: ModelOption[] = [];
  const full = new Set<string>();
  if (!isRecord(json)) {
    problems.push(
      "expected an object like { default: { model, sub_agent_model }, providers: { google: { models: [...] } } }."
    );
  } else {
    problems.push(...unknownKeys("models", json, TOP_KEYS));
    const providers = json["providers"];
    if (!isRecord(providers) || Object.keys(providers).length === 0) {
      problems.push(
        'providers: required, an object with at least one provider, e.g. { "google": { "models": ["gemini-4-argon"] } }.'
      );
    } else {
      const named = new Map<string, string>(); // provider -> the key that named it first
      for (const [rawName, entry] of Object.entries(providers)) {
        const provider = canonicalProvider(rawName); // `Google` and `gemini` both list under `google`, as routing reads them
        const where = `providers.${rawName}`;
        if (!/^[a-z0-9][a-z0-9_-]*$/.test(provider)) {
          problems.push(`${where}: not a provider name (letters, digits, "_" or "-").`);
          continue;
        }
        const first = named.get(provider);
        if (first !== undefined) {
          problems.push(`${where}: the same provider as "${first}" (${provider}); list its models under one key.`);
          continue;
        }
        named.set(provider, rawName);
        if (!isRecord(entry)) {
          problems.push(`${where}: expected an object like { "models": [...] }.`);
          continue;
        }
        problems.push(...unknownKeys(where, entry, ["models"]));
        const list = entry["models"];
        if (!Array.isArray(list) || list.length === 0) {
          problems.push(`${where}.models: required, a non-empty list of model ids.`);
          continue;
        }
        list.forEach((raw, i) => {
          const at = `${where}.models[${i}]`;
          let id = "";
          let compactionAtPercent: number | undefined;
          let compactionAt: number | undefined;
          let contextWindow: number | undefined;
          if (typeof raw === "string") {
            id = raw.trim();
          } else if (isRecord(raw)) {
            problems.push(...unknownKeys(at, raw, MODEL_ENTRY_KEYS));
            id = typeof raw["id"] === "string" ? raw["id"].trim() : "";
            if (!id) return void problems.push(`${at}.id: expected a non-empty string.`);
            if (raw["compaction_at_percent"] !== undefined) {
              try {
                compactionAtPercent = checkCompactionPercent(
                  raw["compaction_at_percent"],
                  `${at}.compaction_at_percent`
                );
              } catch (err) {
                problems.push(err instanceof Error ? err.message : String(err));
              }
            }
            if (raw["compaction_at"] !== undefined) {
              try {
                compactionAt = parseCompactionTokens(raw["compaction_at"], `${at}.compaction_at`);
              } catch (err) {
                problems.push(err instanceof Error ? err.message : String(err));
              }
            }
            if (raw["context_window"] !== undefined) {
              try {
                contextWindow = checkContextWindow(raw["context_window"], `${at}.context_window`);
              } catch (err) {
                problems.push(err instanceof Error ? err.message : String(err));
              }
            }
            if (compactionAtPercent !== undefined && compactionAt !== undefined) {
              problems.push(`${at}: set either compaction_at or compaction_at_percent, not both.`);
            }
            if (compactionAt !== undefined && contextWindow !== undefined && compactionAt > contextWindow) {
              problems.push(`${at}: compaction_at (${compactionAt}) exceeds context_window (${contextWindow}).`);
            }
          } else {
            return void problems.push(
              `${at}: expected a model id string or an object like { id, compaction_at_percent?, compaction_at?, context_window? }.`
            );
          }
          if (!id) return void problems.push(`${at}: expected a non-empty string.`);
          if (id.includes("*")) return void problems.push(`${at}: "${id}" has a wildcard; list every model by name.`);
          if (id.includes("/") && canonicalProvider(id.slice(0, id.indexOf("/"))) === provider)
            return void problems.push(
              `${at}: "${id}" starts with "${provider}/"; list the id without the provider prefix, the SDK adds it.`
            );
          const model = `${provider}/${id}`;
          if (full.has(model)) return void problems.push(`${at}: "${id}" is listed twice.`);
          full.add(model);
          options.push({
            provider,
            id,
            model,
            ...(compactionAtPercent !== undefined ? { compactionAtPercent } : {}),
            ...(compactionAt !== undefined ? { compactionAt } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
          });
        });
      }
    }
    const def = json["default"];
    if (!isRecord(def)) {
      problems.push(
        'default: required, an object like { "model": "google/gemini-4-argon", "sub_agent_model": "google/gemini-4-argon" }.'
      );
    } else {
      problems.push(...unknownKeys("default", def, DEFAULT_KEYS));
      for (const key of REQUIRED_DEFAULT_KEYS) {
        const v = def[key];
        if (typeof v !== "string" || !v.trim()) problems.push(`default.${key}: required, a "provider/model" string.`);
        else if (!full.has(canonicalModelId(v)))
          problems.push(
            `default.${key}: "${v}" is not in the list (write it as "provider/model" and list the model under its provider).`
          );
      }
      const comp = def["compaction_model"];
      if (comp !== undefined) {
        if (typeof comp !== "string" || !comp.trim())
          problems.push('default.compaction_model: expected a non-empty "provider/model" string.');
        else if (!full.has(canonicalModelId(comp)))
          problems.push(
            `default.compaction_model: "${comp}" is not in the list (write it as "provider/model" and list the model under its provider).`
          );
      }
    }
  }
  if (problems.length > 0) {
    throw new ConfigError(
      `[Agent Accelerator] Invalid models config (${problems.length} problem${problems.length === 1 ? "" : "s"}): ${problems.map((p, i) => `(${i + 1}) ${p}`).join(" ")}`
    );
  }
  const def = (json as { default: { model: string; sub_agent_model: string; compaction_model?: string } }).default;
  return deepFreeze({
    default: {
      model: canonicalModelId(def.model),
      sub_agent_model: canonicalModelId(def.sub_agent_model),
      ...(def.compaction_model !== undefined ? { compaction_model: canonicalModelId(def.compaction_model) } : {}),
    },
    models: options,
  });
}

let current: ModelList | undefined;
const listeners = new Set<() => void>();
let ids: Map<string, Set<string>> | undefined;

// Tells the caches that read the list (the catalog) that it changed; in: setModels and resetModels, out: their listeners.
function changed(): void {
  ids = undefined;
  for (const fn of listeners) fn();
}

/** Runs `fn` whenever the list is set or cleared (the catalog drops its filtered views). Internal. */
export function onModelsChange(fn: () => void): void {
  listeners.add(fn);
}

/**
 * Sets the models this program allows, from the exact `models.json` shape (see the file header). Validates everything
 * first: on any problem it throws one `ConfigError` and keeps what was set before. Embed the JSON in your code; the SDK
 * never reads it from disk. Calling it again replaces the list.
 */
export function setModels(json: unknown): void {
  current = parseModels(json);
  changed();
}

/** The allowed models (`default` plus every `provider/model`, frozen) for a picker, or `undefined` when `setModels` was never called. */
export function listModels(): ModelList | undefined {
  return current;
}

/** Forgets the list (tests only; not exported from the barrel). The user's file is not touched. */
export function resetModels(): void {
  current = undefined;
  changed();
}

/** The ids allowed for one provider: `undefined` when no list is set (everything is allowed), an empty set when the list has no model of that provider. Internal: the catalog's read-time filter. */
export function allowedIds(provider: string): ReadonlySet<string> | undefined {
  if (!current) return undefined;
  if (!ids) {
    ids = new Map();
    for (const m of current.models) {
      let provided = ids.get(m.provider);
      if (!provided) {
        provided = new Set();
        ids.set(m.provider, provided);
      }
      provided.add(m.id);
    }
  }
  return ids.get(provider) ?? new Set();
}

/** True when `provider/id` may be used: always without a list, else only if it is listed. */
function isModelAllowed(provider: string, id: string): boolean {
  return !current || (allowedIds(provider)?.has(id) ?? false);
}

/** Throws a {@link ModelNotAllowedError} (listing the available models) unless `provider/id` is allowed. Called by `resolveModel`, the Agent constructor and `importSession`. */
export function assertModelAllowed(provider: string, id: string): void {
  if (!current || isModelAllowed(provider, id)) return;
  throw new ModelNotAllowedError(
    `${provider}/${id}`,
    current.models.map((m) => m.model)
  );
}

type Choice = "model" | "sub_agent_model";

// Checks a chosen model id against the list (when there is one) and saves it in the user's file of the given home; in: setModel and setSubAgentModel, out: the file.
function saveChoice(field: Choice, id: string, home: string | undefined): void {
  const full = typeof id === "string" ? canonicalModelId(id) : "";
  if (!full)
    throw new ConfigError(
      `[Agent Accelerator] ${field === "model" ? "setModel" : "setSubAgentModel"} expects a "provider/model" string.`
    );
  if (current && !current.models.some((m) => m.model === full))
    throw new ModelNotAllowedError(
      full,
      current.models.map((m) => m.model)
    );
  saveUserFile((f) => void (f[field] = full), home);
}

/** Saves the user's choice of main model in `<home>/configs.json` (`options.home`, else the process home); it must be on the program's list when there is one (else `ModelNotAllowedError`, nothing saved). Agents of that home built without an explicit `model` use it. */
export function setModel(id: string, options?: { home?: string }): void {
  saveChoice("model", id, options?.home);
}

/** Saves the user's choice of worker model (see {@link setModel}). */
export function setSubAgentModel(id: string, options?: { home?: string }): void {
  saveChoice("sub_agent_model", id, options?.home);
}

// The model to use when an Agent names none: the saved choice in the Agent's home (if the list still has it), else the program's default; in: the worker core's fallback chains, out: `provider/model` or undefined.
function chosen(field: Choice, home: string | undefined): string | undefined {
  const raw = currentUserFile(home)[field];
  const saved = raw && canonicalModelId(raw); // a hand edit may write `Gemini/...`
  if (saved && (!current || current.models.some((m) => m.model === saved))) return saved;
  if (saved)
    warnOnce(
      "config.saved_model_ignored",
      `The saved ${field} "${saved}" is not on the program's model list any more and is ignored.`,
      { field, model: saved }
    );
  return current?.default[field];
}

/** The main model when none is given: the choice saved in `home` (an Agent's own, else the process home), else the program's default, else `undefined`. Internal. */
export function chosenModel(home?: string): string | undefined {
  return chosen("model", home);
}

/** The worker model when none is given (same rule). Internal. */
export function chosenSubAgentModel(home?: string): string | undefined {
  return chosen("sub_agent_model", home);
}

/** The configured default compaction model (`default.compaction_model`), or `undefined` when unset. Internal. */
export function chosenCompactionModel(): string | undefined {
  return current?.default.compaction_model;
}

/** Optional compaction overrides declared on a `setModels()` entry for `modelId`. Internal. */
export function getModelCompactionConfig(modelId: string):
  | {
      compactionAtPercent?: number;
      compactionAt?: number;
      contextWindow?: number;
    }
  | undefined {
  if (!current) return undefined;
  const canonical = canonicalModelId(modelId);
  const found = current.models.find((m) => m.model === canonical);
  if (!found) return undefined;
  return {
    ...(found.compactionAtPercent !== undefined ? { compactionAtPercent: found.compactionAtPercent } : {}),
    ...(found.compactionAt !== undefined ? { compactionAt: found.compactionAt } : {}),
    ...(found.contextWindow !== undefined ? { contextWindow: found.contextWindow } : {}),
  };
}
