/**
 * A list of models that OpenRouter publishes (embedding models, decision models), read from OpenRouter's own API and cached
 * in the catalog folder (`<cache>/<file>`). One factory serves every such list, so each one follows the model catalog's
 * rules: a fresh copy is used as is, a failed refresh keeps the old copy (and is not retried for 10 minutes, nor is a failure
 * without any copy), the `catalog_refresh: "off"` setting stops every automatic download, and the file is written with the
 * durable writer. The list is read from OpenRouter's address (the `base_urls.openrouter` setting, else the default). Nothing
 * here touches the network unless a refresh is asked for or a copy is missing or stale.
 */
import * as fs from "node:fs";
import { isRecord } from "../utils/guards.ts";
import { readTextCapped } from "../utils/body.ts";
import * as path from "node:path";
import { baseUrlSetting, getSetting } from "../config/settings.ts";
import { telemetryBus } from "../telemetry.ts";
import { ConfigError, ProviderError } from "../types/errors.ts";
import { DEFAULT_BASE_URLS } from "../providers/base-urls.ts";
import { getApiKey } from "../utils/env.ts";
import { writeFileDurable } from "../utils/durable.ts";
import { DEFAULT_CATALOG_TTL_MS, REFRESH_FAILURE_BACKOFF_MS, getCacheDir } from "./catalog-cache.ts";

/** The list is about 100 KB; anything far above that is not the list. */
const MAX_LIST_BYTES = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

/** What makes one list different from another. */
interface OpenRouterListSpec<T> {
  /** File name inside the catalog folder, e.g. `openrouter-embeddings.json`. */
  file: string;
  /** Where the list is, under OpenRouter's API address (`base_urls.openrouter`, else the default), e.g. `/embeddings/models`. */
  path: string;
  /** What the list is called in messages, e.g. `embedding model list`. */
  what: string;
  /** Bus codes of the two warnings. */
  codes: { writeFailed: string; refreshFailed: string };
  /** `true`: the list needs the OpenRouter key, and a refresh without one is a `ConfigError` before any request (the decision list; the embedding list is public). */
  needsKey?: boolean;
  /** Turns the downloaded JSON into entries (unusable ones skipped); throws when the body is not the list. */
  parse(body: unknown, now: number): T[];
  /** Optional extra check for entries loaded from a saved cache file (required arrays, etc.). */
  validateEntry?(entry: Record<string, unknown>): boolean;
}

/** Options of a refresh. */
export interface RefreshOpenRouterListOptions {
  /** Download even when the saved copy is still fresh. */
  force?: boolean;
  /** How long the new copy counts as fresh, in ms. Default 12 hours (the catalog's). */
  ttlMs?: number;
  /** Fetch timeout in ms. Default 15 000. */
  timeoutMs?: number;
  /** Another list URL (tests). The `base_urls.openrouter` setting already moves every list to a proxy. */
  apiUrl?: string;
  /** Per-call OpenRouter base URL override (used instead of `base_urls.openrouter` so a proxy key goes only to the proxy). */
  baseUrl?: string;
  /** A `fetch` to use instead of the global one. */
  fetch?: typeof fetch;
  /** OpenRouter key for a list that needs one (else the environment's). */
  apiKey?: string;
  /** Key overrides, as everywhere in the SDK. */
  env?: Record<string, string>;
}

/** What the saved file holds. */
interface Saved<T> {
  version: 1;
  fetchedAt: number;
  ttlMs: number;
  source: string;
  models: T[];
}

/** What `createOpenRouterList` gives a list module: read the saved list, refresh it, make sure it is fresh, forget it (tests). */
export interface OpenRouterList<T> {
  read(): readonly T[];
  refresh(options?: RefreshOpenRouterListOptions): Promise<readonly T[]>;
  ensure(options?: RefreshOpenRouterListOptions): Promise<readonly T[]>;
  reset(): void;
}

/** Builds the reader, refresher and "ensure" functions of one OpenRouter list; each list module calls it once. */
export function createOpenRouterList<T>(spec: OpenRouterListSpec<T>): OpenRouterList<T> {
  // Path of the saved list in the current cache folder (follows `setHome` and `catalog_cache_dir`); in: every function here, out: a path.
  const filePath = (): string => path.join(getCacheDir(), spec.file);

  // The saved file when it has the expected shape, else undefined; in: loadSaved, out: Saved.
  const parseSaved = (file: string): Saved<T> | undefined => {
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (
        isRecord(raw) &&
        raw["version"] === 1 &&
        typeof raw["fetchedAt"] === "number" &&
        typeof raw["ttlMs"] === "number" &&
        Number.isFinite(raw["ttlMs"]) &&
        raw["ttlMs"] > 0 &&
        Array.isArray(raw["models"])
      ) {
        const models = raw["models"].filter(
          (m) =>
            isRecord(m) &&
            typeof m["model"] === "string" &&
            typeof m["provider"] === "string" &&
            typeof m["id"] === "string" &&
            (!spec.validateEntry || spec.validateEntry(m))
        );
        // why: envelope and required entry fields were just validated above.
        return { ...(raw as Record<string, unknown>), models } as unknown as Saved<T>;
      }
    } catch {
      // why: no file or a damaged one: the list is simply not known yet.
    }
    return undefined;
  };

  // Remembers the parsed file so neither a lookup nor `ensure` parses it again; keyed by path and modification time, so another process's refresh is seen.
  let memo: { file: string; mtimeMs: number; saved: Saved<T> | undefined } | undefined;
  // A list that could not be written to disk (read-only folder): kept for this process only, keyed by cache path.
  let memoryOnly: { file: string; saved: Saved<T> } | undefined;

  // The saved file, parsed once per version of it (one stat per call); undefined when it is missing or not the list; in: read, refresh and ensure, out: Saved.
  const loadSaved = (): Saved<T> | undefined => {
    const file = filePath();
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      return undefined;
    }
    if (memo?.file === file && memo.mtimeMs === mtimeMs) return memo.saved;
    const saved = parseSaved(file);
    memo = { file, mtimeMs, saved };
    return saved;
  };

  // Returns the newer copy between disk and in-memory fallback for the current cache file; in: read, refresh and ensure, out: Saved.
  const currentSaved = (): Saved<T> | undefined => {
    const disk = loadSaved();
    if (memoryOnly && memoryOnly.file === filePath() && (!disk || memoryOnly.saved.fetchedAt >= disk.fetchedAt)) {
      return memoryOnly.saved;
    }
    return disk;
  };

  // The models from the saved list (or newer in-memory fallback) without any network call; in: lookups, out: the entries.
  const read = (): readonly T[] => currentSaved()?.models ?? [];

  // True while the saved copy is within its own TTL; in: refresh and ensure, out: a boolean.
  const isFresh = (saved: Saved<T> | undefined): boolean => {
    if (!saved) return false;
    const age = Date.now() - saved.fetchedAt;
    return age >= 0 && age < saved.ttlMs;
  };

  // Downloads the list and saves it (unless the saved copy is still fresh and `force` is not set); a list that needs a key and has none is a ConfigError before any request; a failed download or a reply that is not the list is a ProviderError (retryable only for a network error or a passing HTTP status), leaving the saved copy as it was; in: ensure and callers, out: the models.
  const refresh = async (options: RefreshOpenRouterListOptions = {}): Promise<readonly T[]> => {
    if (
      options.ttlMs !== undefined &&
      (typeof options.ttlMs !== "number" || !Number.isFinite(options.ttlMs) || options.ttlMs <= 0)
    ) {
      throw new ConfigError(
        `[Agent Accelerator] ttlMs must be a positive finite number of milliseconds (got ${String(options.ttlMs)}).`
      );
    }
    if (!options.force && isFresh(currentSaved())) return read();
    const base = (options.baseUrl || baseUrlSetting("openrouter") || DEFAULT_BASE_URLS.openrouter).replace(/\/+$/, "");
    const url = options.apiUrl ?? `${base}${spec.path}`;
    const key = spec.needsKey ? getApiKey("openrouter", options.apiKey, options.env) : undefined;
    if (spec.needsKey && !key)
      throw new ConfigError(
        `[Agent Accelerator] The OpenRouter ${spec.what} needs an OpenRouter key. Set OPENROUTER_API_KEY or pass apiKey.`
      );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let status: number | undefined;
    try {
      const res = await (options.fetch ?? fetch)(url, {
        headers: { Accept: "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        signal: controller.signal,
      });
      if (!res.ok) {
        status = res.status;
        throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
      }
      const text = await readTextCapped(res, MAX_LIST_BYTES);
      if (text.length > MAX_LIST_BYTES) throw new Error("the reply is too large to be the model list");
      const now = Date.now();
      const models = spec.parse(JSON.parse(text), now);
      const saved: Saved<T> = {
        version: 1,
        fetchedAt: now,
        ttlMs: options.ttlMs ?? DEFAULT_CATALOG_TTL_MS,
        source: url,
        models,
      };
      const file = filePath();
      try {
        writeFileDurable(file, JSON.stringify(saved), { backup: false });
      } catch (err) {
        telemetryBus.emitWarning(
          spec.codes.writeFailed,
          `[Agent Accelerator] Could not save the OpenRouter ${spec.what} (${err instanceof Error ? err.message : String(err)}). Using it from memory for this process.`,
          { path: file }
        );
        memoryOnly = { file, saved };
        return models;
      }
      memoryOnly = undefined;
      memo = undefined; // the next read sees the new file
      return read();
    } catch (err) {
      const passing = status === undefined || status === 408 || status === 425 || status === 429 || status >= 500;
      throw new ProviderError(
        `[openrouter] could not read the ${spec.what} from ${url}: ${err instanceof Error ? err.message : String(err)}`,
        { provider: "openrouter", retryable: passing, ...(status !== undefined ? { status } : {}) }
      );
    } finally {
      clearTimeout(timer);
    }
  };

  /** Last failed download per cache path and URL: for 10 minutes no other download is tried for that target. */
  const lastFailures = new Map<string, { at: number; error: unknown }>();
  let inFlight: Promise<readonly T[]> | undefined;

  // The models, downloading the list only when needed: a fresh copy is returned at once; a missing or stale one is refreshed (one download at a time); a failed refresh falls back to a stale copy (with a warning), and without any copy the failure is thrown, again for 10 minutes without another download; `catalog_refresh: "off"` never downloads; in: the one-call functions, out: the models.
  const ensure = async (options: RefreshOpenRouterListOptions = {}): Promise<readonly T[]> => {
    const saved = currentSaved();
    if (!options.force && isFresh(saved)) return read();
    if (getSetting("catalog_refresh") === "off") return read();
    const base = (options.baseUrl || baseUrlSetting("openrouter") || DEFAULT_BASE_URLS.openrouter).replace(/\/+$/, "");
    const url = options.apiUrl ?? `${base}${spec.path}`;
    const failKey = `${filePath()}::${url}`;
    const lastFailure = lastFailures.get(failKey);
    if (!options.force && lastFailure && Date.now() - lastFailure.at < REFRESH_FAILURE_BACKOFF_MS) {
      if (saved) return read();
      throw lastFailure.error;
    }
    inFlight ??= refresh({ ...options, force: true })
      .then((models) => {
        lastFailures.delete(failKey);
        return models;
      })
      .finally(() => {
        inFlight = undefined;
      });
    try {
      return await inFlight;
    } catch (err) {
      if (!(err instanceof ConfigError)) lastFailures.set(failKey, { at: Date.now(), error: err }); // a missing key costs no request: it is checked again on every call
      if (!saved) throw err;
      telemetryBus.emitWarning(
        spec.codes.refreshFailed,
        `[Agent Accelerator] The OpenRouter ${spec.what} could not be refreshed; the saved copy from ${new Date(saved.fetchedAt).toISOString()} is used. ${err instanceof Error ? err.message : String(err)}`,
        { fetchedAt: saved.fetchedAt }
      );
      return read();
    }
  };

  // Forgets the in-memory copy and the failure backoff (tests only); in: test hooks, out: nothing.
  const reset = (): void => {
    memo = undefined;
    memoryOnly = undefined;
    lastFailures.clear();
    inFlight = undefined;
  };

  return { read, refresh, ensure, reset };
}

/** A price string such as "0.00000008" per token as USD per 1M tokens, or undefined when it is not a number. */
export function pricePerMillion(v: unknown): number | undefined {
  const n = typeof v === "string" || typeof v === "number" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? Number((n * 1_000_000).toFixed(6)) : undefined;
}
