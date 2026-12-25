/** Cache-key clamping and central secret redaction shared by the provider adapters. */

const CACHE_KEY_MAX = 64;

/** Clamps a cache/session affinity key to the provider-safe 64-character limit. */
export function clampCacheKey(key?: string): string | undefined {
  if (!key) return undefined;
  const chars = Array.from(key);
  if (chars.length <= CACHE_KEY_MAX) return key;
  return chars.slice(0, CACHE_KEY_MAX).join("");
}

// ---------------------------------------------------------------------------
// Central redaction helpers (temporary home to avoid owner conflicts).
// Providers must call these instead of maintaining local deny-lists.
// ---------------------------------------------------------------------------

/** Header and query-parameter name deny-list (case-insensitive substring match; `auth` covers `authorization` and `x-auth`). */
const REDACT_HEADER_SUBSTRINGS = ["key", "token", "secret", "cookie", "auth", "password", "passwd"];

/**
 * Credential-looking values. Anchored on a non-alphanumeric boundary so plain
 * words that merely contain "sk-" (e.g. `Task-Manager`, `Disk-Cache`) are NOT
 * redacted, while `sk-…`, `gsk_…`, `xoxb-…` and `AIza…` tokens are.
 */
const SENSITIVE_VALUE_PATTERNS: RegExp[] = [
  /(^|[^A-Za-z0-9])(sk|gsk|xox[a-z]?)[-_][A-Za-z0-9_-]{8,}/,
  /(^|[^A-Za-z0-9])AIza[A-Za-z0-9_-]{10,}/,
];

// True when a header or query-parameter name contains key, token, secret, cookie, auth, password or passwd; in: redactHeadersCentral and redactUrlSecrets, out: a boolean.
function headerNameIsSensitive(name: string): boolean {
  const lower = String(name ?? "").toLowerCase();
  return REDACT_HEADER_SUBSTRINGS.some((s) => lower.includes(s));
}

// True when a string looks like a credential (sk-, gsk_, xox, AIza, long Bearer token); in: the redactors, out: a boolean.
function valueLooksSensitive(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const v = value.trim();
  if (SENSITIVE_VALUE_PATTERNS.some((re) => re.test(v))) return true;
  // Bearer-style long tokens: "Bearer <20+ chars>"
  if (/^bearer\s+\S{20,}/i.test(v)) return true;
  return false;
}

/**
 * Redacts sensitive header values. Returns a shallow copy; input untouched.
 * Deny-list (name contains): *key*, *token*, *secret*, cookie, *auth*, password, passwd.
 * Value patterns (redacted regardless of name): sk-, AIza, gsk-, xox-.
 */
export function redactHeadersCentral(headers: Record<string, unknown> | undefined | null): Record<string, unknown> {
  if (!headers || typeof headers !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (headerNameIsSensitive(k) || valueLooksSensitive(v)) out[k] = "[REDACTED]";
    else out[k] = v;
  }
  return out;
}

// Decodes a URL-encoded query part, or keeps it as written when it is malformed; in: redactUrlSecrets, out: the text its name and value are judged by.
function decodeQueryPart(part: string): string {
  try {
    return decodeURIComponent(part.replace(/\+/g, " "));
  } catch {
    return part;
  }
}

/**
 * Redacts the secrets of a URL kept for the audit trail: `user:password@` credentials, and the value of each query
 * parameter whose name is on the deny-list (`api-key`, `access_token`, `client_secret` ...) or whose value looks like
 * a key. Everything else is kept as written.
 */
export function redactUrlSecrets(url: string): string {
  // Match greedily up to the last `@` before `/`, `?`, `#` or whitespace so passwords containing `@` are fully hidden.
  const out = url.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#\s]+@/, "$1[REDACTED]@");
  const q = out.indexOf("?");
  if (q < 0) return out;
  const hash = out.indexOf("#", q);
  const end = hash < 0 ? out.length : hash;
  const query = out
    .slice(q + 1, end)
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq < 0) return pair;
      const name = decodeQueryPart(pair.slice(0, eq));
      const secret = headerNameIsSensitive(name) || valueLooksSensitive(decodeQueryPart(pair.slice(eq + 1)));
      return secret ? `${pair.slice(0, eq)}=[REDACTED]` : pair;
    })
    .join("&");
  return out.slice(0, q + 1) + query + out.slice(end);
}
