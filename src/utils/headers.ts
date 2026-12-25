import type { ProviderId } from "../types/model.ts";
import { clampCacheKey } from "./cache.ts";
import { isRecord } from "./guards.ts";

/** True in a browser, worker or React Native scope (never a Node or Bun process, even with DOM shims), where custom headers cause CORS preflights and the remote-fetch guard has nothing to protect; in: header building and `safe-io.ts`, out: a boolean. */
export function isBrowserRuntime(): boolean {
  try {
    // A server running jsdom/happy-dom/SSR globals still exposes Node or Bun versions: keep fetch guards active.
    if (typeof process !== "undefined" && (process.versions?.node || process.versions?.bun)) return false;
    const g = globalThis as {
      window?: { document?: unknown };
      WorkerGlobalScope?: unknown;
      importScripts?: unknown;
      navigator?: { product?: string };
    };
    if (typeof g.window !== "undefined" && typeof g.window.document !== "undefined") return true;
    // Web Workers / Service Workers have no window.document but are still
    // CORS-constrained browser scopes: custom x-* headers trigger preflights
    // the providers never allow-list (surfaces as `TypeError: Failed to fetch`).
    if (typeof g.WorkerGlobalScope !== "undefined") return true;
    if (typeof g.importScripts === "function") return true;
    if (typeof g.navigator !== "undefined" && g.navigator?.product === "ReactNative") return true;
    return false;
  } catch {
    return false;
  }
}

let cachedSdkVersion: string | undefined;

/** Reads the SDK's own version once from its package.json (never the host app's `npm_package_version`); in: buildSessionHeaders and catalog-cache, out: a version string. */
export function sdkVersion(): string {
  if (cachedSdkVersion !== undefined) return cachedSdkVersion;
  let version = "unknown";
  try {
    const fs = typeof process !== "undefined" ? process.getBuiltinModule?.("node:fs") : undefined;
    const parsed: unknown = fs
      ? JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
      : undefined;
    const found = isRecord(parsed) ? parsed["version"] : undefined;
    if (typeof found === "string" && found) version = found;
  } catch {
    // why: a missing file or a runtime without `node:fs` leaves the version "unknown"; the header is only a label.
  }
  cachedSdkVersion = version;
  return version;
}

// ---------------------------------------------------------------------------
// Attribution: opt-in OpenRouter headers, none by default.
// ---------------------------------------------------------------------------

/** Configurable attribution headers (OpenRouter `HTTP-Referer` / `X-Title`). */
export interface AttributionConfig {
  referer?: string;
  title?: string;
  userAgent?: string;
}

let attribution: AttributionConfig = {};

/**
 * Configures global attribution headers (OpenRouter `HTTP-Referer` / `X-Title`).
 * Defaults to none: nothing is sent unless you call this, so your traffic is
 * never credited to a site or app you did not choose.
 * @example `setAttribution({ referer: "https://example.com", title: "My App" });`
 */
export function setAttribution(cfg: AttributionConfig): void {
  attribution = { ...attribution, ...cfg };
  if (cfg.referer === undefined && cfg.title === undefined && cfg.userAgent === undefined) {
    // Explicit empty reset: `setAttribution({})` clears prior values.
    if (Object.keys(cfg).length === 0) attribution = {};
  }
}

/** Returns a copy of the current attribution config (default `{}`). */
export function getAttribution(): AttributionConfig {
  return { ...attribution };
}

/** First-class providers with documented session-affinity headers. */
const FIRST_CLASS = new Set(["google", "openai", "openrouter"]);

/** Case-insensitive header lookup. */
function findHeaderKey(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return k;
  }
  return undefined;
}

/**
 * Sets a header case-insensitively (removes any case-variant duplicate
 * first). Use when applying canonical `Authorization` / `Content-Type` over
 * user-supplied `customHeaders` so `authorization` + `Authorization` never
 * coexist on the wire.
 * @example `setHeaderCaseInsensitive(headers, "Authorization", "Bearer k");`
 */
export function setHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): void {
  const existing = findHeaderKey(headers, name);
  if (existing !== undefined && existing !== name) delete headers[existing];
  headers[name] = value;
}

// ---------------------------------------------------------------------------
// Thought-signature namespacing.
// ---------------------------------------------------------------------------

/**
 * Returns true when a stored signature may be echoed on `currentProvider`:
 * one with no provider recorded (a hand-built history) echoes everywhere, a tagged one only on a match.
 */
export function shouldEchoSignature(storedProvider: unknown, currentProvider: string): boolean {
  if (!storedProvider) return true;
  return storedProvider === currentProvider;
}

const BROWSER_DROPPED = new Set([
  "user-agent",
  "x-session-id",
  "x-client-request-id",
  "session_id",
  "x-goog-api-client",
]);

// Drops the headers a browser may not or should not send; in: buildSessionHeaders, out: the safe headers.
function stripForBrowser(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (BROWSER_DROPPED.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Builds provider-specific session, cache-affinity, and attribution headers.
 *
 * Attribution is configurable via `setAttribution()` (default none; no
 * referer/title is ever sent unless you set one). Custom (non-first-class)
 * prefixes receive minimal `x-session-id`/`x-client-request-id` affinity only
 * (no `session_id` alias, no attribution) when a session id is present.
 * `customHeaders` merge case-insensitively against canonical names.
 *
 * Browser note: custom `x-*` session/affinity headers force a CORS preflight
 * (`OPTIONS`) and providers only allow-list their own documented headers, so a
 * preflight failure surfaces as a bare `TypeError: Failed to fetch`. In browser
 * runtimes this returns only CORS-safe attribution headers (OpenRouter
 * `HTTP-Referer` / `X-Title`); session affinity still flows via `providerOptions`
 * (`promptCacheKey`), never via headers.
 * @example `const headers = buildSessionHeaders("google", undefined, "session-123");`
 */
export function buildSessionHeaders(
  provider: ProviderId | string,
  customHeaders?: Record<string, string>,
  explicitSessionId?: string
): Record<string, string> {
  const browser = isBrowserRuntime();
  const attr = getAttribution();
  const headers: Record<string, string> = {};
  if (!browser) {
    setHeaderCaseInsensitive(headers, "User-Agent", attr.userAgent ?? `Agent-Accelerator/${sdkVersion()}`);
  }
  for (const [k, v] of Object.entries(customHeaders ?? {})) {
    const existing = findHeaderKey(headers, k);
    if (existing !== undefined && existing !== k) delete headers[existing];
    headers[k] = v;
  }

  const sessionId = clampCacheKey(explicitSessionId);
  const isFirstClass = FIRST_CLASS.has(provider);

  const getHeader = (name: string): string | undefined => {
    const key = findHeaderKey(headers, name);
    return key !== undefined ? headers[key] : undefined;
  };

  // OpenRouter app attribution is strictly opt-in (`setAttribution`): by default
  // a user's traffic is not credited to any third-party app or site.
  const applyOpenRouterAttribution = (): void => {
    if (attr.referer !== undefined && getHeader("HTTP-Referer") === undefined) headers["HTTP-Referer"] = attr.referer;
    if (attr.title !== undefined && getHeader("X-Title") === undefined) headers["X-Title"] = attr.title;
  };

  if (sessionId && !browser) {
    if (provider === "openrouter") {
      setHeaderCaseInsensitive(headers, "x-session-id", sessionId);
      setHeaderCaseInsensitive(headers, "x-client-request-id", sessionId);
      applyOpenRouterAttribution();
    } else if (provider === "google") {
      if (getHeader("x-goog-api-client") === undefined) {
        headers["x-goog-api-client"] = `agent-accelerator/${sdkVersion()}`;
      }
      setHeaderCaseInsensitive(headers, "x-session-id", sessionId);
      setHeaderCaseInsensitive(headers, "x-client-request-id", sessionId);
    } else if (isFirstClass) {
      setHeaderCaseInsensitive(headers, "x-session-id", sessionId);
      setHeaderCaseInsensitive(headers, "x-client-request-id", sessionId);
      setHeaderCaseInsensitive(headers, "session_id", sessionId);
    } else {
      // Custom OpenAI-compatible prefix: headers-only affinity. Bodies carry
      // no affinity key on strict endpoints, so only the minimal pair is
      // sent (no `session_id` alias, no attribution).
      setHeaderCaseInsensitive(headers, "x-session-id", sessionId);
      setHeaderCaseInsensitive(headers, "x-client-request-id", sessionId);
    }
  } else if (provider === "openrouter") {
    applyOpenRouterAttribution();
  }

  // Google's client header names the library and its version, as Google's own SDKs do (`name/version`).
  if (provider === "google" && !browser && getHeader("x-goog-api-client") === undefined) {
    headers["x-goog-api-client"] = `agent-accelerator/${sdkVersion()}`;
  }

  if (browser) return stripForBrowser(headers);
  return headers;
}
