/**
 * Shared provider helpers.
 *
 * Single home for the `redactedHeaders` / `readErrorPayload` /
 * `parseArguments` / `normalizeThinkingParts` helpers of every REST transport,
 * plus timeout/signal and id helpers.
 */
import { toConciseProviderError } from "../utils/errors.ts";
import { noop } from "../utils/noop.ts";
import { beforeFirst } from "../utils/text.ts";
import { CHAT_REPLY_LIMIT, ERROR_BODY_LIMIT, readTextCapped } from "../utils/body.ts";
import { isTimerDelay } from "../utils/timer.ts";
import { getApiKey } from "../utils/env.ts";
import { baseUrlSetting } from "../config/settings.ts";
import { safeStringify } from "../utils/serialization.ts";
import type { ModelSpec, ProviderGenerateResult, ProviderRequestOptions } from "../types/model.ts";
import { withRetries } from "../utils/retry.ts";
import { redactHeadersCentral } from "../utils/cache.ts";
import { TRUNCATED_ARGS_KEY, isTruncatedArguments } from "../types/tool.ts";
import { SSEParser } from "../streaming/sse-parser.ts";
import type { AssistantMessageEventStream } from "../streaming/event-stream.ts";
import type { Message } from "../types/message.ts";
import { AgentResponse } from "../types/response.ts";
import { ProviderError, TimeoutError, abortError } from "../types/errors.ts";
import { DEFAULT_BASE_URLS } from "./base-urls.ts";
import { buildSessionHeaders, setHeaderCaseInsensitive } from "../utils/headers.ts";

/** The arguments of a tool call as an object: a JSON text is parsed and an object (some OpenAI-compatible servers send one) is taken as it is; anything else becomes the truncated-arguments marker, which always holds text. */
export function parseArguments(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null || raw === "") return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  const text = argumentsText(raw) ?? String(raw);
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { [TRUNCATED_ARGS_KEY]: text };
  } catch {
    return { [TRUNCATED_ARGS_KEY]: text };
  }
}

/** Which streamed tool call a Chat Completions tool-call piece belongs to: its `index` when it has one (starting a new call if that index already holds a different non-empty id); without one, a new call when it carries an id other than the current call's, else the current call `last`. */
export function streamedCallIndex(
  piece: { index?: unknown; id?: unknown },
  calls: ReadonlyMap<number, { id: string }>,
  last: number
): number {
  const newId = typeof piece.id === "string" && piece.id ? piece.id : undefined;
  if (typeof piece.index === "number") {
    const existing = calls.get(piece.index)?.id;
    if (newId && existing && existing !== newId) {
      return Math.max(-1, ...calls.keys()) + 1;
    }
    return piece.index;
  }
  const current = calls.get(last)?.id;
  if (newId && current && current !== newId) {
    return Math.max(-1, ...calls.keys()) + 1;
  }
  return last;
}

/** The JSON text of a tool call's `arguments` as the wire sent them: text as it is, an object or a list as its JSON; undefined for anything else (nothing to add). */
export function argumentsText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return value !== null && typeof value === "object" ? JSON.stringify(value) : undefined;
}

/** Trims/collapses assembled thinking parts (no edge-tripling). */
export function normalizeThinkingParts(parts: string[]): string | undefined {
  const cleaned = parts.map((p) => p.replace(/\n{3,}/g, "\n\n").trim()).filter((p) => p.length > 0);
  return cleaned.length > 0 ? cleaned.join("\n") : undefined;
}

// The readable text of one `reasoning_details` block: its `text` (`reasoning.text`), or its `summary` (`reasoning.summary`, a text or a list of `{ text }`); an encrypted block has none; in: reasoningParts, out: one thinking part or "".
function detailText(block: unknown): string {
  if (!block || typeof block !== "object") return "";
  const b = block as Record<string, unknown>;
  if (typeof b["text"] === "string" && b["text"]) return b["text"];
  const summary = b["summary"];
  if (typeof summary === "string") return summary;
  if (!Array.isArray(summary)) return "";
  return summary
    .map((entry) => (typeof (entry as { text?: unknown })?.text === "string" ? (entry as { text: string }).text : ""))
    .join("");
}

/** The readable thinking of one Chat Completions message or stream delta: the text of each `reasoning_details` block, else `reasoning_content` (DeepSeek, vLLM, Qwen), else `reasoning`. Blocks with text win, so thinking sent in two fields is read once; blocks without text (encrypted, or an empty list) do not hide the plain fields. */
export function reasoningParts(source: unknown): string[] {
  if (!source || typeof source !== "object") return [];
  const s = source as Record<string, unknown>;
  const details = Array.isArray(s["reasoning_details"]) ? s["reasoning_details"].map(detailText).filter(Boolean) : [];
  if (details.length > 0) return details;
  for (const key of ["reasoning_content", "reasoning"]) {
    const value = s[key];
    if (typeof value === "string" && value) return [value];
  }
  return [];
}

/**
 * Redacts secret-bearing headers for the raw audit trail via the central
 * deny-list: any header whose NAME contains key / token / secret / cookie /
 * authorization (so `x-api-key`, `api-key`, `cf-aig-authorization` …), plus any
 * value that looks like a credential. Everything else passes through.
 */
export function redactedHeaders(headers: Record<string, string>): Record<string, string> {
  return redactHeadersCentral(headers) as Record<string, string>;
}

/**
 * Extracts `{ message, code, errorType, raw, limitSource }` from a non-2xx JSON body. Handles
 * OpenAI `type`, OpenRouter `metadata.error_type` + `metadata.raw` + `metadata.limit_source`, and Google
 * `status` code shapes; unknown bodies degrade to a 300-char slice.
 */
export function readErrorPayload(bodyText: string): {
  message: string;
  code?: string | number;
  errorType?: string;
  raw?: string;
  limitSource?: string;
} {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    const err = (
      first as {
        error?: {
          message?: string;
          code?: string | number;
          type?: string;
          status?: string | number;
          metadata?: { error_type?: string; raw?: unknown; limit_source?: unknown };
        };
      }
    )?.error;
    if (err && typeof err.message === "string") {
      const code = err.code ?? err.status;
      const errorType = err.type ?? err.metadata?.error_type ?? (first as { error_type?: string })?.error_type;
      const rawCandidate =
        (err as { metadata?: { raw?: unknown } }).metadata?.raw ??
        (first as { metadata?: { raw?: unknown } })?.metadata?.raw;
      const raw =
        typeof rawCandidate === "string" && rawCandidate.trim() ? rawCandidate.trim().slice(0, 500) : undefined;
      return {
        message: err.message,
        ...(code !== undefined ? { code } : {}),
        ...(typeof errorType === "string" ? { errorType } : {}),
        ...(raw ? { raw } : {}),
        ...(typeof err.metadata?.limit_source === "string" ? { limitSource: err.metadata.limit_source } : {}),
      };
    }
    return { message: bodyText.slice(0, 300) };
  } catch {
    return { message: bodyText.slice(0, 300) };
  }
}

/** Retryable incomplete-stream error for truncated SSE: a `ProviderError` whose `code` is `incomplete_stream`. */
export function incompleteStreamError(provider: string, modelId: string): Error {
  const err = toConciseProviderError(
    Object.assign(new Error("Stream ended without terminal event"), {
      statusCode: 502,
      transient: true,
      retryable: true,
      url: provider,
    }),
    provider,
    modelId
  );
  return Object.assign(err, { code: "incomplete_stream" });
}

/**
 * True when an error signals an evicted/invalid chained interaction
 * (Google Interactions `404` / `{code: not_found}` on REST, `{event_type:
 * error, error: {code: not_found}}` on SSE). Structured-data only: HTTP
 * status, `code`, or `errorType` — never message text.
 */
export function isNotFoundChainError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as Record<string, unknown>;
  const status = Number(
    (err["status"] as number | undefined) ??
      (err["statusCode"] as number | undefined) ??
      ((err["response"] as Record<string, unknown> | undefined)?.["status"] as number | undefined) ??
      NaN
  );
  if (status === 404) return true;
  // `providerCode` on a wrapped ProviderError (its `code` is the SDK kind), `code` on a raw error.
  return [err["providerCode"], err["code"], err["errorType"]].some(
    (c) => String(c ?? "").toLowerCase() === "not_found"
  );
}

/** Per-request timeout ms from provider options. */
export function timeoutFor(options: { timeoutMs?: number } | undefined): number | undefined {
  const t = (options as { timeoutMs?: unknown } | undefined)?.timeoutMs;
  return typeof t === "number" && Number.isFinite(t) && t > 0 ? Math.floor(t) : undefined;
}

// The reason a request timer aborts with: a retryable TimeoutError, which `fetch` rejects with, so the retry layers see a timeout and never the caller's own abort; in: combinedSignal and withAbortTimer, out: the abort reason.
function requestTimeout(ms: number): TimeoutError {
  return new TimeoutError(`[Agent Accelerator] Provider request timed out after ${ms} ms.`);
}

// Error codes that name a temporary failure, by the HTTP status they stand for (Google's gRPC names, OpenAI's, and the usual names of OpenAI-compatible servers); in: errorCodeStatus.
const TEMPORARY_CODE_STATUS: Record<string, number> = {
  rate_limit_exceeded: 429,
  rate_limit: 429,
  too_many_requests: 429,
  resource_exhausted: 429,
  overloaded: 503,
  overloaded_error: 503,
  unavailable: 503,
  service_unavailable: 503,
  internal: 500,
  internal_error: 500,
  internal_server_error: 500,
  server_error: 500,
  bad_gateway: 502,
  gateway_timeout: 504,
  deadline_exceeded: 504,
  timeout: 504,
};

/** The HTTP status an error code sent inside a reply or a stream stands for (the HTTP status itself was 200), so the retry layers classify it: a number from 100 to 599 (also as text) is that status, a known temporary name gives its 429 or 5xx (any case, `-` or a space read as `_`), anything else none, so the error stays final. */
export function errorCodeStatus(code: unknown): number | undefined {
  if (typeof code === "number") return Number.isInteger(code) && code >= 100 && code <= 599 ? code : undefined;
  if (typeof code !== "string") return undefined;
  const name = code.trim();
  if (/^\d{3}$/.test(name)) return errorCodeStatus(Number(name));
  return TEMPORARY_CODE_STATUS[name.toLowerCase().replace(/[\s-]+/g, "_")];
}

/** The retryable ProviderError of an answer the provider ended with `finish_reason: "error"` (its upstream model failed while answering), counted as a 502; `what` names the stream or the reply. */
export function finishReasonError(provider: string, modelId: string, url: string, what: string): Error {
  return toConciseProviderError(
    Object.assign(new Error(`${what} ended with finish_reason "error" (the upstream model failed)`), {
      statusCode: 502,
      url: url.split("?")[0],
    }),
    provider,
    modelId
  );
}

/** True for a timeout (an SDK `TimeoutError`, or a platform one such as `AbortSignal.timeout`'s), as opposed to the caller's abort. */
export function isTimeoutError(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === "TimeoutError";
}

/** Merges a parent signal with a timeout into one effective signal; the timer aborts it with a TimeoutError, the parent with its own reason. No timeout (unset, 0, `Infinity`, past the timer maximum) returns the parent as is. Caller must call cleanup when the request settles: it stops the timer and takes the listener off the parent, which outlives the request (a run's signal). */
export function combinedSignal(
  signal?: AbortSignal,
  timeoutMs?: number
): { signal: AbortSignal | undefined; cleanup: () => void } {
  if (!isTimerDelay(timeoutMs)) return { signal, cleanup: noop };
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    try {
      ctrl.abort(requestTimeout(timeoutMs));
    } catch {
      // why: cancelling or releasing something that is already closed is harmless.
    }
  }, timeoutMs);
  try {
    timer.unref?.();
  } catch {
    // why: cancelling or releasing something that is already closed is harmless.
  }
  const onParentAbort = () => {
    cleanup();
    try {
      ctrl.abort(signal?.reason);
    } catch {
      // why: cancelling or releasing something that is already closed is harmless.
    }
  };
  const cleanup = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  };
  if (signal?.aborted) {
    cleanup();
    ctrl.abort(signal.reason); // the caller's reason survives (`interrupt(new Error("..."))`)
  } else signal?.addEventListener("abort", onParentAbort, { once: true });
  return { signal: ctrl.signal, cleanup };
}

/** A MIME type lower-cased and without parameters (`application/pdf; charset=binary` -> `application/pdf`), `undefined` when empty; in: the adapters' and the modality check's type comparisons, out: the bare type. */
export function bareMime(mime: string | undefined): string | undefined {
  return mime ? beforeFirst(mime, ";").trim().toLowerCase() || undefined : undefined;
}

/** The assistant tool-call ids of a history not already answered by a structured `tool_result`, queued per tool name in order: a tool message whose content is a plain string takes the next unanswered id of its tool's queue; in: the history builders, out: the queues they `shift()`. */
export function callIdsByName(messages: Message[]): Map<string, string[]> {
  const pairing = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part.type === "tool_call") pairing.set(part.id, part.callId || part.id);
    }
  }
  const answered = new Set<string>();
  for (const m of messages) {
    if (m.role !== "tool" || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part.type === "tool_result") answered.add(pairing.get(part.id) || part.id);
    }
  }
  const queues = new Map<string, string[]>();
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part.type !== "tool_call") continue;
      const resolved = part.callId || part.id;
      if (answered.has(resolved)) continue;
      const queue = queues.get(part.name) ?? [];
      queue.push(resolved);
      queues.set(part.name, queue);
    }
  }
  return queues;
}

/** The headers of every Google request (chat, images, videos, embeddings, decisions): the client headers `User-Agent` and `x-goog-api-client` and the caller's headers (`buildSessionHeaders`, no session-affinity headers: Google keeps context through the interaction chain), JSON unless the caller set a content type, and the key as `x-goog-api-key` (never `?key=` in a URL, which would reach logs; a proxy's `"unused"` key leaves the caller's own auth alone); out: the header record. */
export function googleHeaders(
  options: { headers?: Record<string, string> } | undefined,
  apiKey: string
): Record<string, string> {
  const headers = buildSessionHeaders("google", options?.headers, undefined);
  if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type"))
    headers["Content-Type"] = "application/json";
  if (apiKey !== "unused") setHeaderCaseInsensitive(headers, "x-goog-api-key", apiKey);
  return headers;
}

/** Crypto-backed tool-call id, no Math.random primary. */
export function newToolCallId(prefix = "call"): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

// The header names that carry a key or token by themselves: the usual bearer one, Cloudflare AI Gateway's, Anthropic's and Azure's key headers, and Google's.
const AUTH_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "cf-aig-authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
]);

/**
 * True when custom headers already carry auth (a proxy or gateway): a non-empty `Authorization`, `cf-aig-authorization`,
 * `x-api-key`, `api-key` or `x-goog-api-key`, any case. Callers return `"unused"` instead of throwing missing-key.
 */
export function hasAuthHeader(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  return Object.entries(headers).some(
    ([k, v]) => AUTH_HEADERS.has(k.toLowerCase()) && typeof v === "string" && v.trim().length > 0
  );
}

/** True for truncated streamed tool args (the `__truncated_raw` marker from `parseStreamedToolArguments`). */
export function hasTruncatedToolArguments(args: unknown): boolean {
  return isTruncatedArguments(args);
}

/** True while a turn's stored wire items still say what the history says (the text and the tool calls), so an edited answer is sent as edited. */
export function sameAnswer(message: Message, text: string, calls: Array<[string, unknown]>): boolean {
  const parts =
    typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
  let held = "";
  const heldCalls: Array<[string, unknown]> = [];
  for (const part of parts) {
    if (part.type === "text") held += part.text;
    // A cut call is stored on the wire with an empty input.
    else if (part.type === "tool_call")
      heldCalls.push([part.name, hasTruncatedToolArguments(part.arguments) ? {} : (part.arguments ?? {})]);
  }
  return JSON.stringify([held.trim(), heldCalls]) === JSON.stringify([text.trim(), calls]);
}

// True when a stream with no terminal event left a tool call whose arguments never fully arrived (none at all, or cut mid-JSON); in: the adapter's assembled calls and their records, out: its incomplete_stream guard.
export function hasUnfinishedToolCall(
  calls: Iterable<{ startArgs: string; deltaArgs: string }>,
  toolCalls: Array<{ arguments: unknown }>
): boolean {
  for (const c of calls) if (!c.startArgs.trim() && !c.deltaArgs.trim()) return true;
  return toolCalls.some((c) => isTruncatedArguments(c.arguments));
}

/** Short hash for tool-ID clamping (FNV-1a, 8 hex chars, no deps). */
export function shortHashId(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * An id made safe for a wire that takes `[a-zA-Z0-9_-]` and at most `max` characters (and, with `noTrailingUnderscore`,
 * no `_` at the end). A valid id is sent as it is. Any other keeps its readable part (other characters as `_`, cut to
 * leave room) plus `_` and a hash of the whole id, so two ids that differ only where the change happened (`a.b` and
 * `a_b`, `call_1` and `call_1_`, a long shared start) never become one. An empty id is `fallback`. A call and its result
 * go through it alike, so they still pair. In: the adapters' history builders and stream parsers, out: the wire id.
 */
export function wireSafeId(
  id: string,
  max: number,
  fallback: string,
  options?: { noTrailingUnderscore?: boolean }
): string {
  const raw = String(id ?? "");
  if (raw === "") return fallback;
  const valid =
    raw.length <= max && /^[a-zA-Z0-9_-]+$/.test(raw) && !(options?.noTrailingUnderscore && raw.endsWith("_"));
  if (valid) return raw;
  const hash = shortHashId(raw);
  let readable = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, max - hash.length - 1);
  if (options?.noTrailingUnderscore) readable = readable.replace(/_+$/, "");
  return `${readable || fallback.slice(0, max - hash.length - 1)}_${hash}`;
}

/** A tool-call id within the 40-character Chat Completions limit (`wireSafeId`: a `callId|itemId` pipe or another character outside `[a-zA-Z0-9_-]`, or a longer id, gets a hash of the whole id, so ids never merge); empty is `call_unknown`. */
export function clampToolCallId(id: string): string {
  return wireSafeId(id, 40, "call_unknown");
}

// The finish reason of a turn that produced tool calls: `tool_calls`, except that a turn cut off by the output limit (`length`) keeps saying so when one of its calls was cut mid-JSON; in: the wire finish reason + the assembled calls, out: each streaming adapter.
export function toolTurnFinishReason(finishReason: string, toolCalls: Array<{ arguments: unknown }>): string {
  return finishReason === "length" && toolCalls.some((c) => isTruncatedArguments(c.arguments))
    ? "length"
    : "tool_calls";
}

// The JSON text of a tool call's arguments for a history message: `{}` for a call whose streamed arguments were cut off (the internal `__truncated_raw` marker was never the model's own output and is never resent); in: a stored tool call, out: each adapter's history builder.
export function toolArgumentsJson(args: unknown): string {
  return isTruncatedArguments(args) ? "{}" : JSON.stringify(args || {});
}

/** Plain lower-cased header record from a fetch `Headers` object. */
export function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

/**
 * Parses a rate-limit hint from response headers into milliseconds:
 * `retry-after-ms`, then `retry-after` (delta-seconds or HTTP-date).
 * Returns undefined when absent or unparseable.
 */
export function parseRetryAfterMs(
  headers: Record<string, string> | undefined,
  now: number = Date.now()
): number | undefined {
  if (!headers) return undefined;
  const get = (name: string): string | undefined => {
    for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) return v;
    return undefined;
  };
  const ms = get("retry-after-ms");
  if (ms !== undefined && ms.trim() !== "" && Number.isFinite(Number(ms)) && Number(ms) >= 0)
    return Math.round(Number(ms));
  const ra = get("retry-after");
  if (ra === undefined || ra.trim() === "") return undefined;
  const secs = Number(ra);
  if (Number.isFinite(secs)) return secs >= 0 ? Math.round(secs * 1000) : undefined;
  const at = Date.parse(ra);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** A response that is known to have a body stream: what `openStreamResponse` gives back. */
export type StreamingResponse = Response & { body: ReadableStream<Uint8Array> };

// True when the response has a body stream; in: openStreamResponse, out: a type guard.
function hasBody(res: Response): res is StreamingResponse {
  return res.body !== null;
}

/** A stream request answered in one piece (a JSON body, not an event stream), as the adapter's `readPlainReply` read it. */
export interface PlainReply<T> {
  plain: T;
}

// True when a successful response is a JSON body rather than an event stream (a server or proxy that ignored `stream: true`, or answered with an error object); in: openStreamResponse, out: whether readPlainReply reads it.
function isPlainJsonReply(res: Response): boolean {
  const type = (res.headers.get("content-type") ?? "").toLowerCase();
  return type.includes("json") && !type.includes("event-stream");
}

/**
 * Opens an SSE response, retrying transient failures (429/5xx/network) BEFORE
 * any byte is consumed, so a streaming caller gets the same resilience as
 * `generate()`. Once this resolves the stream is live and never retried.
 * `onHttpError` must throw (usually the adapter's concise `throwIfError`).
 * A JSON body is read whole (with the chat reply cap) and handed to `readPlainReply`, which reads it the way the
 * adapter's `generate()` does and throws for an error or a reply that cannot be used, so those are retried here too.
 */
export function openStreamResponse<T>(args: {
  fetchOnce: () => Promise<Response>;
  onHttpError: (res: Response, bodyText: string) => void;
  noBodyError: () => Error;
  readPlainReply: (res: Response, bodyText: string) => T;
  retry: ReturnType<typeof retryOptionsFrom>;
  signal: AbortSignal;
  label: { providerId: string; modelId: string };
}): Promise<StreamingResponse | PlainReply<T>> {
  return withRetries(
    async (): Promise<StreamingResponse | PlainReply<T>> => {
      const res = await args.fetchOnce();
      if (!res.ok) {
        const text = await readTextCapped(res, ERROR_BODY_LIMIT).catch(() => "");
        args.onHttpError(res, text);
      }
      if (!hasBody(res)) throw args.noBodyError();
      if (isPlainJsonReply(res))
        return { plain: args.readPlainReply(res, await readTextCapped(res, CHAT_REPLY_LIMIT)) };
      return res;
    },
    { ...args.retry, signal: args.signal, label: args.label }
  );
}

const PLAIN_REPLY_CHUNK = 512 * 1024;

/** Splits a whole reply text into chunks under the stream event size cap without splitting surrogate pairs; in: endWithPlainReply and plainReplyAsStream, out: chunks. */
export function splitEventText(text: string): string[] {
  if (text.length <= PLAIN_REPLY_CHUNK) return [text];
  const chunks: string[] = [];
  for (let i = 0; i < text.length; ) {
    let end = Math.min(text.length, i + PLAIN_REPLY_CHUNK);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--; // never split a UTF-16 surrogate pair
    }
    chunks.push(text.slice(i, end));
    i = end;
  }
  return chunks;
}

/** Ends a stream with a reply that came in one piece: its thinking and text as delta chunks, each tool call and the end event, then the response. */
export function endWithPlainReply(eventStream: AssistantMessageEventStream, result: ProviderGenerateResult): void {
  if (result.thinking) {
    let partialThinking = "";
    for (const chunk of splitEventText(result.thinking)) {
      partialThinking += chunk;
      eventStream.push({ type: "thinking_delta", thinkingDelta: chunk, partialThinking });
    }
  }
  if (result.text) {
    let partialText = "";
    for (const chunk of splitEventText(result.text)) {
      partialText += chunk;
      eventStream.push({ type: "text_delta", delta: chunk, partialText });
    }
  }
  for (const toolCall of result.toolCalls ?? []) eventStream.push({ type: "tool_call_complete", toolCall });
  const { usage, finishReason, responseId } = result;
  eventStream.push({ type: "done", delta: "", usage, finishReason, responseId });
  eventStream.end(new AgentResponse(result));
}

/** Retry knobs from provider request options, in the shape `withRetries` expects. */
export function retryOptionsFrom(
  options:
    | {
        maxRetries?: number;
        maxRetryDelayMs?: number;
        retryBaseDelayMs?: number;
        retryBudgetMs?: number;
      }
    | undefined
): { maxRetries?: number; maxRetryDelayMs?: number; baseDelayMs?: number; retryBudgetMs?: number } {
  return {
    maxRetries: options?.maxRetries,
    maxRetryDelayMs: options?.maxRetryDelayMs,
    baseDelayMs: options?.retryBaseDelayMs,
    retryBudgetMs: options?.retryBudgetMs,
  };
}

// ---------------------------------------------------------------------------
// Streaming scaffold shared by the SSE adapters (abort linking, request timer, read loop, end-of-stream check, failure)
// ---------------------------------------------------------------------------

// Ties a provider stream to the caller's signal and to the stream's own cancel: one controller that aborts when either does; in: an adapter's stream(), out: the controller its request uses and the `release` its finally block calls.
export function linkStreamAbort(
  eventStream: AssistantMessageEventStream,
  signal: AbortSignal | undefined
): { linked: AbortController; release: () => void } {
  const linked = new AbortController();
  const forwardUserAbort = (): void => {
    try {
      linked.abort((signal as { reason?: unknown } | undefined)?.reason);
    } catch {
      try {
        linked.abort();
      } catch {
        // why: cancelling or releasing something that is already closed is harmless.
      }
    }
  };
  if (signal?.aborted) forwardUserAbort();
  else signal?.addEventListener("abort", forwardUserAbort, { once: true });
  const removeStreamCancel = eventStream.onCancel(() => {
    try {
      linked.abort();
    } catch {
      // why: cancelling or releasing something that is already closed is harmless.
    }
  });
  return {
    linked,
    release: () => {
      try {
        signal?.removeEventListener("abort", forwardUserAbort);
      } catch {
        // why: cancelling or releasing something that is already closed is harmless.
      }
      try {
        removeStreamCancel();
      } catch {
        // why: cancelling or releasing something that is already closed is harmless.
      }
    },
  };
}

// Runs one request attempt under its own timer: the attempt's signal follows `controller` (the caller's abort, the stream's cancel) and also aborts after `ms` with a TimeoutError, which ends only this attempt, so the opener's retry can run (no timer when unset); in: an adapter's fetchOnce, out: its Response.
export async function withAbortTimer<T>(
  controller: AbortController,
  ms: number | undefined,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  if (!isTimerDelay(ms)) return run(controller.signal);
  const attempt = new AbortController();
  const timer = setTimeout(() => {
    try {
      attempt.abort(requestTimeout(ms));
    } catch {
      // why: cancelling or releasing something that is already closed is harmless.
    }
  }, ms);
  try {
    return await run(AbortSignal.any([controller.signal, attempt.signal]));
  } finally {
    clearTimeout(timer);
  }
}

// Reads an SSE response body to its end, handing each `data:` payload to `onData`; stops with an AbortError as soon as the stream is aborted or cancelled, and with a non-retryable ProviderError when one event grows past the chat reply cap (64 MB); on any early end (abort, `onData` throwing, the cap) it cancels the body so the connection closes at once; in: the opened Response body of an SSE adapter, out: calls to onData.
export async function readSseData(
  body: ReadableStream<Uint8Array>,
  linked: AbortController,
  eventStream: AssistantMessageEventStream,
  onData: (data: string) => void
): Promise<void> {
  const parser = new SSEParser();
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const abort = (): Error => abortError("Stream aborted");
  const onAbort = (): void => void reader.cancel().catch(noop); // an aborted body is already errored: its cancel() rejects, and nobody else listens
  linked.signal.addEventListener("abort", onAbort, { once: true });
  let finished = false;
  try {
    while (true) {
      if (linked.signal.aborted || eventStream.isCancelled()) throw abort();
      const { done, value } = await reader.read();
      if (done) break;
      for (const m of parser.feed(decoder.decode(value, { stream: true }))) onData(m.data);
      if (parser.pendingLength() > CHAT_REPLY_LIMIT)
        throw new ProviderError(
          `[Agent Accelerator] One event of the provider's stream is larger than ${CHAT_REPLY_LIMIT / 1024 / 1024} MB, so the stream was stopped.`,
          { retryable: false }
        );
    }
    for (const m of parser.flush()) onData(m.data);
    finished = true;
  } finally {
    linked.signal.removeEventListener("abort", onAbort);
    if (finished) {
      try {
        reader.releaseLock();
      } catch {
        // why: cancelling or releasing something that is already closed is harmless.
      }
    } else await reader.cancel().catch(noop); // the connection closes now, not when the body is collected
  }
  if (linked.signal.aborted || eventStream.isCancelled()) throw abort();
}

// The error to fail with when a stream ended without its final event while carrying no content or an unfinished tool call, or, for a wire that marks no end of its own (`cut`), with half an answer; whatever the body's content type (a JSON body never gets here: openStreamResponse reads it whole); in: the adapter's state after reading, out: `eventStream.fail`, else undefined.
export function incompleteStreamCheck(a: {
  provider: string;
  modelId: string;
  hasTerminal: boolean;
  empty: boolean;
  unfinishedCall: boolean;
  cut?: boolean;
}): Error | undefined {
  if (a.hasTerminal || !(a.empty || a.unfinishedCall || a.cut)) return undefined;
  return incompleteStreamError(a.provider, a.modelId);
}

// Fails a stream with the right error: a timeout stays a `TimeoutError`, an abort (the signal, the stream's cancel, or an AbortError) becomes the plain `AbortError`, anything else passes through; in: an adapter's catch block, out: the stream's result() rejection.
export function failStream(eventStream: AssistantMessageEventStream, linked: AbortController, err: unknown): void {
  const raw = err instanceof Error ? err : new Error(String(err));
  // A timeout stays a timeout: a request timer's error, or the reason a whole-call timer aborted the stream with.
  const reason: unknown = linked.signal.reason;
  if (linked.signal.aborted && isTimeoutError(reason) && reason instanceof Error) return eventStream.fail(reason);
  const isAbort =
    linked.signal.aborted || eventStream.isCancelled() || (raw as { name?: string }).name === "AbortError";
  eventStream.fail(isAbort ? abortError("Stream aborted") : raw);
}

/** A tool result as the text of a tool message or function_call_output; in: each adapter's history builder, out: a string. */
export function resultToOutput(result: unknown): string {
  if (typeof result === "string") return result;
  return safeStringify(result);
}

/** The model id without its provider scope (`prefix` matches the scope, case-insensitive); in: a first-class adapter, out: the bare id. */
export function stripModelScope(model: string | ModelSpec, prefix: RegExp): string {
  const rawId = typeof model === "string" ? model : model.id;
  return rawId.replace(prefix, "");
}

/** The key of a first-class provider (option, then environment), `unused` when custom headers carry the auth; in: each request, out: the key or undefined. */
export function resolveProviderApiKey(provider: string, options?: ProviderRequestOptions): string | undefined {
  const key = getApiKey(provider, options?.apiKey, options?.env);
  if (key) return key;
  if (hasAuthHeader(options?.headers)) return "unused";
  return undefined;
}

/** The base URL of a first-class provider (option, then the `base_urls` setting, then its default in `base-urls.ts`) without trailing slashes; in: each request, out: a URL. */
export function resolveProviderBaseUrl(
  provider: keyof typeof DEFAULT_BASE_URLS,
  options?: ProviderRequestOptions
): string {
  return (options?.baseUrl || baseUrlSetting(provider) || DEFAULT_BASE_URLS[provider]).replace(/\/+$/, "");
}

/** The OpenRouter provider-routing keys taken from the `openrouter` setting (`order`, `only`, `ignore`, `allow_fallbacks`, `require_parameters`, `zdr`, `data_collection`, `sort`); the text and the image adapters both read them. */
export const OPENROUTER_ROUTING_KEYS = [
  "order",
  "only",
  "ignore",
  "allow_fallbacks",
  "require_parameters",
  "zdr",
  "data_collection",
  "sort",
] as const;

/** The tokens of one modality in a by-modality list (names compare in lower case), or undefined when the list does not mention it. */
export function modalityTokens(
  list: ReadonlyArray<{ modality?: string; tokens?: number }> | undefined,
  modality: string
): number | undefined {
  const want = modality.toLowerCase();
  const hits = (list ?? []).filter((m) => m.modality?.toLowerCase() === want);
  return hits.length > 0 ? hits.reduce((n, m) => n + (m.tokens ?? 0), 0) : undefined;
}
