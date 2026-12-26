/**
 * Generic OpenAI-compatible Chat Completions provider
 * (`POST {baseUrl}/chat/completions`, streaming on the same endpoint).
 *
 * Serves EVERY custom prefix (`groq/…`, `ollama/…`, `cerebras/…`, …) with one
 * strict-subset implementation of the OpenAI Chat Completions wire — no SDK
 * transport anywhere in this file.
 *
 * All endpoint-specific HTTP, headers, auth, request construction,
 * response/SSE parsing, and wire transformations live HERE — never in the
 * canonical layer (`src/providers.ts`).
 *
 * Strictness contract (differs from the old lenient passthrough on purpose):
 * - Requests carry ONLY standard Chat Completions fields (`model`, `messages`,
 *   `tools`, `tool_choice`, `stream`, plus `max_tokens`/
 *   when explicitly set). No `reasoning`, `service_tier`,
 *   `session_id`, `prompt_cache_key`, or other extras: strict endpoints
 *   (groq, ollama, …) fail unknown body properties, so anything unsupported
 *   is warn+drop, never sent.
 * - `text`, `image_url`, and `input_audio` parts are sent; `video`/`file`
 *   parts fail fast with a one-line error naming the remedy, instead of a
 *   confusing provider 400.
 * - Prior-turn reasoning is NOT resent (chat history is messages + tool calls
 *   only), except `reasoning_content` for the current tool loop when the same
 *   provider sent it (DeepSeek thinking mode) and echoed Gemini thought signatures.
 * - Gemini models served through OpenAI-compatible endpoints keep working:
 *   `extra_content.google.thought_signature` on tool calls is captured into
 *   the canonical `thoughtSignature` and echoed back verbatim on the next
 *   turn (otherwise the endpoint 400s on missing signatures). Echoes happen
 *   ONLY when a previous turn produced a signature — other endpoints never
 *   see the field.
 *
 * Notes:
 * - STATELESS per request: every turn sends the full canonical `messages`
 *   array explicitly. Session affinity is headers-only best effort
 *   (`x-session-id`); bodies carry no affinity key.
 * - IDs are provider-generated and echoed verbatim (`tool_call_id`). When the
 *   wire omits an id, a generated `call_${random}` id is used as the local
 *   correlation id (and sent back on the next turn).
 * - Local endpoints (localhost / loopback / RFC-1918 / *.local) may omit the
 *   API key (no `Authorization` header is sent then). Any other endpoint
 *   without a key fails fast instead of sending a dummy bearer into a 401.
 */
import type {
  Provider,
  ProviderId,
  ModelSpec,
  ProviderRequestOptions,
  ProviderGenerateResult,
  ProviderRawData,
} from "../types/model.ts";
import type { ProviderContext, ContentPart } from "../types/message.ts";
import { CHAT_REPLY_LIMIT, readTextCapped } from "../utils/body.ts";
import type { StandardToolDeclaration, ToolCallRecord } from "../types/tool.ts";
import type { TokenUsage, ThinkingConfig } from "../types/core.ts";
import { AssistantMessageEventStream } from "../streaming/event-stream.ts";
import { AgentResponse } from "../types/response.ts";
import { getApiKey } from "../utils/env.ts";
import { baseUrlSetting, compatSetting } from "../config/settings.ts";
import { buildSessionHeaders, setHeaderCaseInsensitive, shouldEchoSignature } from "../utils/headers.ts";
import { normalizeMediaInput } from "../utils/media.ts";
import type { MediaDownload } from "../utils/media.ts";
import { toConciseProviderError } from "../utils/errors.ts";
import { assertModalitiesSupported, readableContext } from "./modalities.ts";
import { badReplyError, chatReplyProblem } from "./reply-guard.ts";
import { withRetries } from "../utils/retry.ts";
import { ConfigError, ValidationError } from "../types/errors.ts";
import { DEFAULT_PROMPTS } from "../prompts/prompts.ts";
import {
  parseArguments,
  normalizeThinkingParts,
  newToolCallId,
  redactedHeaders,
  readErrorPayload,
  hasUnfinishedToolCall,
  linkStreamAbort,
  withAbortTimer,
  readSseData,
  reasoningParts,
  argumentsText,
  streamedCallIndex,
  incompleteStreamCheck,
  errorCodeStatus,
  finishReasonError,
  endWithPlainReply,
  failStream,
  toolArgumentsJson,
  toolTurnFinishReason,
  combinedSignal,
  timeoutFor,
  hasAuthHeader,
  bareMime,
  callIdsByName,
  clampToolCallId,
  openStreamResponse,
  retryOptionsFrom,
  headersToRecord,
  parseRetryAfterMs,
  resultToOutput,
} from "./shared.ts";
import { getModelFromCatalog, createGenericModelSpec, modelSupportsStructuredOutput } from "../models/catalog.ts";
import {
  resolveCache,
  mapToolChoiceToOpenAI,
  emitProviderWarning,
  noteProviderTurn,
  parseStreamedToolArguments,
  argumentsUnlessCut,
  selectRawArguments,
  mapOutputToCompatChat,
  mapGenerationParamsToChat,
  normalizeStructuredOutput,
  augmentSystemPromptWithStructuredOutput,
  warnIgnoredMediaResolution,
  warnIgnoredVideoProcessing,
  warnIgnoredToolMedia,
} from "../providers.ts";

// ---------------------------------------------------------------------------
// Chat Completions wire shapes (strict standard subset)
// ---------------------------------------------------------------------------

type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "input_audio"; input_audio: { data: string; format: string } }
  | { type: string; [k: string]: unknown };

type ChatMessage =
  | { role: "system" | "user"; content: string | ChatContentPart[]; name?: string }
  | {
      role: "assistant";
      content: string | null;
      reasoning_content?: string;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
        extra_content?: { google?: { thought_signature?: string } };
      }>;
      name?: string;
    }
  | { role: "tool"; content: string; tool_call_id: string; name?: string }
  | { type: string; [k: string]: unknown };

interface ChatRequestBody {
  model: string;
  messages: ChatMessage[];
  tools?: Array<Record<string, unknown>>;
  /** Streaming only: asks the server to report token usage on the final chunk. */
  stream_options?: { include_usage: boolean };
  tool_choice?: string | { type: "function"; function: { name: string } };
  response_format?: {
    type: "json_schema";
    json_schema: { name: string; schema: Record<string, unknown>; strict: boolean; description?: string };
  };
  stream?: boolean;
  [k: string]: unknown;
}

interface ChatChoice {
  index?: number;
  message?: {
    role?: string;
    content?: string | Array<Record<string, unknown>> | null;
    tool_calls?: Array<{
      id?: string;
      type?: string;
      index?: number;
      function?: { name?: string; arguments?: string | Record<string, unknown> };
      extra_content?: { google?: { thought_signature?: string } };
    }>;
    reasoning?: string | null;
    reasoning_content?: string | null;
    reasoning_details?: Array<{ type?: string; text?: string }>;
    refusal?: string | null;
  };
  delta?: {
    role?: string;
    content?: string | Array<Record<string, unknown>> | null;
    tool_calls?: Array<{
      index?: number;
      id?: string;
      type?: string;
      function?: { name?: string; arguments?: string | Record<string, unknown> };
    }>;
    reasoning_content?: string;
    reasoning?: string;
    reasoning_details?: Array<{ type?: string; text?: string }>;
    refusal?: string | null;
  };
  finish_reason?: string | null;
  error?: { message?: string; code?: string | number };
}

interface ChatResponse {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
  choices?: ChatChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
    cost?: number;
    [k: string]: unknown;
  };
  error?: { message?: string; code?: string | number };
  [k: string]: unknown;
}

// ---------------------------------------------------------------------------
// Request building (canonical -> Chat Completions)
// ---------------------------------------------------------------------------

// Env-variable prefix of a custom provider (`my-llm` becomes `MY_LLM`); in: key and URL lookups, out: the prefix.
function envPrefixOf(prefix: string): string {
  return prefix.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

// Endpoint from the option, the provider's configuration or the `base_urls.<prefix>` setting; throws ConfigError when none (never another vendor's URL), pointing to `openrouter/<prefix>/<model>` when that is an OpenRouter model; in: each request, out: the base URL.
function resolveBaseUrl(
  prefix: string,
  configuredBaseUrl: string | undefined,
  options: ProviderRequestOptions | undefined,
  modelId: string
): string {
  const resolved = options?.baseUrl || configuredBaseUrl || baseUrlSetting(prefix);
  // Never fall back to another vendor's cloud: a custom prefix's API key
  // must only ever travel to the endpoint the developer named.
  if (!resolved) {
    const scoped = `${prefix}/${modelId}`;
    const hint = getModelFromCatalog("openrouter", scoped)
      ? ` "${scoped}" is an OpenRouter model: write "openrouter/${scoped}" to use it through OpenRouter.`
      : "";
    throw new ConfigError(
      `[Agent Accelerator] Missing base URL for "${prefix}". Set base_urls.${prefix} in the settings (or pass baseUrl); custom endpoints never default to api.openai.com.${hint}`
    );
  }
  return resolved.replace(/\/+$/, "");
}

// Key from the option, the provider's configuration, {PREFIX}_API_KEY or {PREFIX}_BASE_API_KEY, or `unused` when custom headers carry the auth; in: each request, out: the key or undefined.
function resolveApiKey(
  prefix: string,
  configuredApiKey: string | undefined,
  options?: ProviderRequestOptions
): string | undefined {
  const clean = (v: unknown): string | undefined => {
    if (typeof v !== "string") return undefined;
    const t = v
      .trim()
      .replace(/^["']|["']$/g, "")
      .trim();
    return t || undefined;
  };
  // {PREFIX}_API_KEY, then {PREFIX}_BASE_API_KEY: in a per-call `env` first, then in `process.env`.
  const key = clean(options?.apiKey) || clean(configuredApiKey) || getApiKey(prefix, undefined, options?.env);
  if (key) return key;
  if (hasAuthHeader(options?.headers)) return "unused";
  return undefined;
}

/** Local endpoints (loopback / LAN / *.local) may omit the API key. Literal IPs only; hostnames like 10.evil.com are not local. */
function isLocalEndpoint(baseUrl: string): boolean {
  try {
    let host = new URL(baseUrl).hostname.toLowerCase();
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "0:0:0:0:0:0:0:1" ||
      host.endsWith(".local")
    ) {
      return true;
    }
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      const parts = host.split(".").map(Number);
      const [a, b] = parts as number[];
      if (a === 10) return true;
      if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 127) return true;
      return false;
    }
    return false;
  } catch {
    return false;
  }
}

/** Strips ONLY the `{prefix}/` scope. Bare ids pass through untouched. */
function cleanModelId(prefix: string, model: string | ModelSpec): string {
  const rawId = typeof model === "string" ? model : model.id;
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return rawId.replace(new RegExp(`^${escaped}/`, "i"), "");
}

// Canonical tool declarations as Chat Completions function tools; in: options.tools, out: request `tools`.
function toCompatTools(tools?: StandardToolDeclaration[]): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: (t.parameters || { type: "object", properties: {} }) as Record<string, unknown>,
      ...(t.strict !== undefined ? { strict: t.strict } : {}),
    },
  }));
}

/** Thinking levels have no portable wire shape on generic endpoints: warn once, send nothing. */
function warnThinkingDropped(prefix: string, thinking: ThinkingConfig | undefined, modelRef: string): void {
  if (!thinking) return;
  const level = thinking.level;
  if (!level || level === "dynamic") return; // server default either way
  emitProviderWarning({
    provider: prefix,
    capability: "thinking level",
    requested: `${level} (${modelRef})`,
    reason:
      "custom OpenAI-compatible endpoints define no portable reasoning control; levels vary by vendor and strict endpoints reject unknown fields.",
    fallback: "the server default (no reasoning payload is sent)",
  });
}

// The Chat Completions `input_audio.format` of an audio type: `wav` or `mp3`, the only two that input takes; any other type (OGG, FLAC, M4A, unknown) is a ValidationError before the network instead of a wrong label; in: contentPartsToBlocks, out: input_audio.format.
function audioFormatFor(mimeType: string, model: ModelRef): "wav" | "mp3" {
  const subtype = (bareMime(mimeType) ?? "").split("/")[1]?.replace(/^x-/, "") ?? "";
  if (subtype === "wav" || subtype === "wave") return "wav";
  if (subtype === "mpeg" || subtype === "mp3") return "mp3";
  throw new ValidationError(
    `[${model.provider}/${model.id}] unsupported audio type ${mimeType || "(unknown)"}: OpenAI-compatible Chat Completions take audio as WAV or MP3. Convert it first, or pass mimeType when the type was not recognized.`,
    { provider: model.provider, model: model.id }
  );
}

/**
 * Rejects `video`/`file` parts before any network call: the strict Chat
 * Completions subset has no shape for them, and a provider 400 would only say
 * so confusingly. Images and audio keep flowing natively.
 */
function assertNoVideoOrFileParts(context: ProviderContext, prefix: string, modelId: string): void {
  let kind: "video" | "file" | undefined;
  for (const msg of context.messages) {
    if (!Array.isArray((msg as { content?: unknown }).content)) continue;
    for (const part of (msg as { content: Array<{ type?: unknown }> }).content) {
      if ((part as { type?: unknown }).type === "video") {
        kind = "video";
        break;
      }
      if ((part as { type?: unknown }).type === "file") {
        kind = "file";
        break;
      }
    }
    if (kind) break;
  }
  if (!kind) return;
  const message =
    kind === "video"
      ? `[${prefix}/${modelId}] unsupported video input (generic OpenAI-compatible endpoints carry text/image/audio only). Use a video-capable model (e.g. google/gemini-*) or drop the video part.`
      : `[${prefix}/${modelId}] unsupported file input (generic OpenAI-compatible endpoints carry text/image/audio only). Use a file-capable model (e.g. google/gemini-*) or convert the document to text before sending it.`;
  throw new ValidationError(message, { provider: prefix, model: modelId });
}

// The context this adapter can send: the new input checked, older media the model or the wire cannot take noted; in: generate/stream, out: the context to build from.
function readable(
  context: ProviderContext,
  prefix: string,
  modelId: string,
  options?: ProviderRequestOptions
): ProviderContext {
  return readableContext(context, prefix, modelId, {
    wire: ["video", "file"],
    note: options?.prompts?.mediaOmitted,
    // Refuses what the model or the wire cannot take; in: the new input, out: nothing or a ValidationError.
    check: (fresh) => {
      assertModalitiesSupported(fresh, prefix, modelId);
      assertNoVideoOrFileParts(fresh, prefix, modelId);
    },
  });
}

/** The provider prefix and model id a request is for, named in its input errors. */
interface ModelRef {
  provider: string;
  id: string;
}

// Text, image (link or data URL) and audio parts as Chat content blocks; in: a user message's parts, out: fullHistoryMessages.
async function contentPartsToBlocks(
  parts: ContentPart[],
  model: ModelRef,
  download?: MediaDownload
): Promise<ChatContentPart[]> {
  const blocks: ChatContentPart[] = [];
  for (const part of parts) {
    if (part.type === "text" && part.text) {
      blocks.push({ type: "text", text: part.text });
    } else if (part.type === "image") {
      const raw = (part as { image?: unknown }).image;
      if (typeof raw === "string" && (raw.startsWith("http://") || raw.startsWith("https://"))) {
        blocks.push({ type: "image_url", image_url: { url: raw } });
        continue;
      }
      const norm = await normalizeMediaInput(
        raw as string | Uint8Array | ArrayBuffer,
        (part as { mimeType?: string }).mimeType,
        download
      );
      blocks.push({ type: "image_url", image_url: { url: norm.dataUrl } });
    } else if (part.type === "audio") {
      const raw = (part as { audio?: unknown }).audio;
      const mimeType = (part as { mimeType?: string }).mimeType;
      // The OpenAI chat audio shape carries data only — always inline.
      const norm = await normalizeMediaInput(raw as string | Uint8Array | ArrayBuffer, mimeType, download);
      blocks.push({
        type: "input_audio",
        input_audio: { data: norm.base64Data, format: audioFormatFor(norm.mimeType, model) },
      });
    }
    // video/file never reach here: assertNoVideoOrFileParts runs first.
  }
  return blocks;
}

/**
 * Builds the FULL explicit history as Chat Completions `messages` (stateless
 * transport: every turn carries everything). Prior-turn reasoning is NOT
 * resent — except echoed Gemini thought signatures, which strict
 * OpenAI-compatible endpoints require on tool calls they generated.
 *
 * Signatures are namespaced — only echo when the stored provider is
 * `google` (or untagged legacy). Signatures minted by other providers never
 * leak onto this transport.
 */
async function fullHistoryMessages(
  context: ProviderContext,
  model: ModelRef,
  bridge = DEFAULT_PROMPTS.toolBridge,
  download?: MediaDownload
): Promise<ChatMessage[]> {
  const pairing = new Map<string, string>();
  for (const m of context.messages) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === "tool_call") {
          pairing.set(part.id, part.callId || part.id);
        }
      }
    }
  }

  const idsByName = callIdsByName(context.messages); // a plain-string tool message takes the next id of its tool
  const lastUserIndex = context.messages.reduce((last, msg, idx) => (msg.role === "user" ? idx : last), -1);
  const messages: ChatMessage[] = [];
  if (context.systemPrompt) {
    messages.push({ role: "system", content: context.systemPrompt });
  }
  let lastRole: string | null = "system";
  for (let mi = 0; mi < context.messages.length; mi++) {
    const m = context.messages[mi];
    if (!m || m.role === "system") continue;
    if (m.role === "user") {
      if (lastRole === "tool") {
        messages.push({ role: "assistant", content: bridge });
      }
      if (typeof m.content === "string") {
        if (m.content) {
          messages.push({ role: "user", content: m.content });
          lastRole = "user";
        }
      } else {
        const blocks = await contentPartsToBlocks(m.content, model, download);
        if (blocks.length > 0) {
          messages.push({ role: "user", content: blocks });
          lastRole = "user";
        }
      }
    } else if (m.role === "assistant") {
      if (typeof m.content === "string") {
        if (m.content) {
          messages.push({ role: "assistant", content: m.content });
          lastRole = "assistant"; // else the next user message gets a bridge turn it does not need
        }
        continue;
      }
      const texts: string[] = [];
      const calls: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
        extra_content?: { google: { thought_signature: string } };
      }> = [];
      for (const part of m.content) {
        if (part.type === "tool_call") {
          const call: {
            id: string;
            type: "function";
            function: { name: string; arguments: string };
            extra_content?: { google: { thought_signature: string } };
          } = {
            id: clampToolCallId(part.callId || part.id),
            type: "function",
            function: { name: part.name, arguments: toolArgumentsJson(part.arguments) },
          };
          // Echo provider-issued thought signatures verbatim so endpoints
          // that minted them (Gemini behind a compat proxy) keep working.
          // Only present when a previous turn captured one — other endpoints
          // never see this field. Echo only google/untagged signatures.
          const storedProvider = (part as { thoughtSignatureProvider?: unknown }).thoughtSignatureProvider;
          if (part.thoughtSignature && shouldEchoSignature(storedProvider, "google")) {
            call.extra_content = { google: { thought_signature: part.thoughtSignature } };
          }
          calls.push(call);
        } else if (part.type === "text" && part.text) {
          texts.push(part.text);
        }
      }
      // Skip empty assistant turns (no text + no tool calls): strict
      // routes reject them, and they carry no signal (pi drop rule).
      if (texts.length === 0 && calls.length === 0) continue;
      const rcStep =
        mi > lastUserIndex &&
        calls.length > 0 &&
        m.providerSteps?.provider === model.provider &&
        typeof m.providerSteps.steps[0] === "string" &&
        m.providerSteps.steps[0]
          ? m.providerSteps.steps[0]
          : undefined;
      messages.push({
        role: "assistant",
        content: texts.length > 0 ? texts.join("\n") : null,
        ...(rcStep !== undefined ? { reasoning_content: rcStep } : {}),
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
      });
      lastRole = "assistant";
    } else if (m.role === "tool") {
      if (typeof m.content === "string") {
        // An imported history's tool message: no part id, so it pairs with the next call of its tool (as on OpenRouter).
        const queue = (m.name && idsByName.get(m.name)) || [];
        messages.push({
          role: "tool",
          tool_call_id: clampToolCallId(queue.shift() || newToolCallId()),
          content: m.content,
          ...(m.name ? { name: m.name } : {}),
        });
        lastRole = "tool";
        continue;
      }
      for (const part of m.content) {
        if (part.type === "tool_result") {
          messages.push({
            role: "tool",
            tool_call_id: clampToolCallId(pairing.get(part.id) || part.id),
            content: resultToOutput(part.result),
            name: part.name,
          });
          lastRole = "tool";
        }
      }
    }
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Response mapping (Chat Completions -> canonical)
// ---------------------------------------------------------------------------

// Chat usage as TokenUsage, clamping cache reads to input; in: a reply or the last stream chunk, out: TokenUsage.
function mapUsage(raw?: ChatResponse["usage"]): TokenUsage {
  const input = raw?.prompt_tokens ?? 0;
  const output = raw?.completion_tokens ?? 0;
  // Canonical invariant: cache hits are a SUBSET of input (no turn may
  // report a >100% hit rate).
  const cached = Math.min(raw?.prompt_tokens_details?.cached_tokens ?? 0, input);
  const usage: TokenUsage = {
    inputTokens: input,
    outputTokens: output,
    totalTokens: raw?.total_tokens ?? input + output,
    cachedTokens: cached,
    cacheReadTokens: cached,
    cacheWriteTokens: raw?.prompt_tokens_details?.cache_write_tokens ?? 0,
    thinkingTokens: raw?.completion_tokens_details?.reasoning_tokens ?? 0,
  };
  // `cost` is an OpenRouter extension. A generic endpoint that sends it may use 0 for "not computed", so only a positive value counts as known (OpenRouter's adapter accepts an explicit 0).
  if (typeof raw?.cost === "number" && raw.cost > 0) {
    usage.cost = { totalCost: raw.cost };
  }
  return usage;
}

// The Gemini thought signature a proxy put on a tool call, if any; in: parseResponse, out: a string or undefined.
function extractSignature(rawTc: { extra_content?: { google?: { thought_signature?: string } } }): string | undefined {
  const sig = rawTc?.extra_content?.google?.thought_signature;
  return typeof sig === "string" && sig ? sig : undefined;
}

/** Tags a captured compat signature with its issuing provider (`google`). */
function withCompatSignature(sig: string | undefined): {
  thoughtSignature?: string;
  thoughtSignatureProvider?: string;
} {
  if (!sig) return {};
  return { thoughtSignature: sig, thoughtSignatureProvider: "google" };
}

// Throws a concise error for an HTTP 200 reply that carries only `error`; in: parseResponse, out: a thrown error.
function throwResponseError(response: ChatResponse, prefix: string, modelId: string): void {
  const sent: unknown = response.error;
  const text = typeof sent === "string" ? sent.trim() : ""; // some servers send `error` as plain text
  const message =
    text ||
    (response.error && typeof response.error.message === "string" && response.error.message
      ? response.error.message
      : "OpenAI-compatible response failed");
  const failure: Record<string, unknown> & Error = new Error(message) as Record<string, unknown> & Error;
  if (response.error?.code !== undefined) failure["code"] = response.error.code;
  const status = errorCodeStatus(response.error?.code); // a rate limit or an overload sent with HTTP 200 is retried
  if (status !== undefined) failure["statusCode"] = status;
  throw toConciseProviderError(failure, prefix, modelId);
}

// Reads a whole Chat Completions reply: parses the JSON, checks it (an error or a reply that cannot be used throws), records the turn and maps it; in: generate, and a stream request answered in one piece, out: ProviderGenerateResult.
function readWholeReply(
  reply: { status: number; statusText: string; headers: Record<string, string>; text: string },
  prefix: string,
  modelId: string,
  stateKey: string | undefined,
  startTime: number,
  request: ProviderRawData["request"]
): ProviderGenerateResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.text);
  } catch {
    throw toConciseProviderError(
      Object.assign(new Error("Invalid JSON response from OpenAI-compatible Chat Completions API"), {
        statusCode: reply.status,
        responseBody: reply.text.slice(0, 500),
        url: request.url,
      }),
      prefix,
      modelId
    );
  }
  const problem = chatReplyProblem(parsed);
  if (problem) throw badReplyError(prefix, modelId, request.url, problem, reply.text);
  const response = parsed as ChatResponse; // checked by chatReplyProblem above
  // Stateless turns never establish chains, but the session store still
  // records the turn so other providers' switch detection keeps working.
  noteProviderTurn(stateKey, prefix);
  return parseResponse(response, prefix, modelId, Date.now() - startTime, {
    request,
    response: { status: reply.status, statusText: reply.statusText, headers: reply.headers, body: response },
  });
}

// Reads text and thinking from Chat Completions `content`, whether plain text or a list of parts (as Mistral reasoning models send); in: parseResponse and streamInto, out: { text, thinking }.
function readContentParts(content: unknown): { text: string; thinking: string[] } {
  if (typeof content === "string") return { text: content, thinking: [] };
  if (!Array.isArray(content)) return { text: "", thinking: [] };
  let text = "";
  const thinking: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const part = item as Record<string, unknown>;
    if (part["type"] === "text" && typeof part["text"] === "string" && part["text"]) {
      text += part["text"];
    } else if (part["type"] === "thinking") {
      const inner = part["thinking"];
      if (typeof part["text"] === "string" && part["text"]) {
        thinking.push(part["text"]);
      } else if (typeof inner === "string" && inner) {
        thinking.push(inner);
      } else if (Array.isArray(inner)) {
        for (const sub of inner) {
          if (sub && typeof sub === "object" && typeof (sub as Record<string, unknown>)["text"] === "string") {
            const subText = (sub as Record<string, unknown>)["text"] as string;
            if (subText) thinking.push(subText);
          }
        }
      }
    }
  }
  return { text, thinking };
}

// Turns a Chat Completions JSON reply into text, thinking, tool calls and usage; in: generate, out: ProviderGenerateResult.
function parseResponse(
  response: ChatResponse,
  prefix: string,
  modelId: string,
  durationMs: number,
  raw: ProviderRawData
): ProviderGenerateResult {
  // Provider-interrupted generations arrive as HTTP 200 carrying ONLY `error`
  // (no `choices`) — must check the body, not just the status.
  if (response.error) throwResponseError(response, prefix, modelId);

  const choice = response.choices?.[0];
  const message = choice?.message;
  // Refusal content surfaces as text with a `refusal` finish reason.
  const refusal = typeof message?.refusal === "string" && message.refusal ? message.refusal : "";
  const parts = readContentParts(message?.content);
  const text = parts.text || refusal;
  // Thinking, display-only here (never resent): `reasoning_details` blocks, else `reasoning_content`, else `reasoning`, else thinking chunks in `content`.
  const fieldThinking = reasoningParts(message);
  const thinkingParts = fieldThinking.length > 0 ? fieldThinking : parts.thinking;
  const toolCalls: ToolCallRecord[] = [];
  const wireReason = choice?.finish_reason ?? undefined;
  for (const tc of message?.tool_calls ?? []) {
    const sent: unknown = tc.function?.arguments;
    const args = argumentsUnlessCut(parseArguments(sent), !!sent, wireReason ?? "");
    const sig = extractSignature(tc);
    toolCalls.push({
      id: tc.id && !tc.id.includes("|") && tc.id.length <= 40 ? tc.id : clampToolCallId(tc.id || newToolCallId()),
      name: tc.function?.name || "unknown",
      arguments: args,
      rawArguments:
        typeof tc.function?.arguments === "string"
          ? tc.function.arguments
          : JSON.stringify(tc.function?.arguments ?? {}),
      ...withCompatSignature(sig),
    } as ToolCallRecord);
  }

  const rawRc =
    typeof message?.reasoning_content === "string" && message.reasoning_content ? message.reasoning_content : undefined;
  if (wireReason === "error") throw finishReasonError(prefix, modelId, raw.request.url, "The reply");
  const finishReason =
    toolCalls.length > 0
      ? toolTurnFinishReason(wireReason || "stop", toolCalls)
      : wireReason === "content_filter"
        ? "content_filter"
        : refusal
          ? "refusal"
          : wireReason || "stop";
  return {
    text,
    thinking: normalizeThinkingParts(thinkingParts),
    ...(rawRc ? { providerSteps: { provider: prefix, steps: [rawRc] } } : {}),
    thoughtSignature: toolCalls.map((c) => c.thoughtSignature).find(Boolean),
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    usage: mapUsage(response.usage),
    finishReason,
    responseId: response.id,
    model: modelId,
    provider: prefix as ProviderId,
    raw,
    durationMs,
  };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export interface CustomProviderOptions {
  /** Human label, defaults to `${prefix} (OpenAI-compatible)` */
  name?: string;
  /** Static baseUrl for this provider. The `base_urls.<prefix>` setting is used when this is not set. */
  baseUrl?: string;
  /** Static apiKey — overrides env. Explicit per-call `apiKey` still wins. */
  apiKey?: string;
  /** Default baseUrl when no env is set. There is no implicit default: without one the request fails fast. */
  defaultBaseUrl?: string;
}

/**
 * Generic OpenAI-compatible provider implemented directly on the Chat
 * Completions REST API (`POST {baseUrl}/chat/completions`, streaming on the
 * same endpoint). One class serves every custom prefix.
 */
export class OpenAICompatibleChatProvider implements Provider {
  readonly id: ProviderId;
  readonly name: string;
  readonly models: ModelSpec[] = [];
  private readonly prefix: string;
  private readonly configuredBaseUrl?: string;
  private readonly configuredApiKey?: string;

  /**
   * Creates an OpenAI-compatible provider for any endpoint prefix.
   *
   * @param prefix Prefix used in model strings and environment variables,
   * such as `groq` for `groq/llama-3.3-70b-versatile`.
   * @param opts Optional endpoint, key, and display-name overrides.
   *
   * @example
   * ```ts
   * const groq = new OpenAICompatibleChatProvider("groq", {
   *   baseUrl: "https://api.groq.com/openai/v1",
   *   apiKey: process.env.GROQ_API_KEY,
   * });
   * ```
   */
  constructor(prefix: string, opts?: CustomProviderOptions) {
    const norm = prefix.trim().toLowerCase().replace(/\/.*$/, "");
    this.prefix = norm;
    this.id = norm as ProviderId;
    this.name = opts?.name ?? `${norm} (OpenAI-compatible)`;
    this.configuredBaseUrl = opts?.baseUrl ?? opts?.defaultBaseUrl;
    this.configuredApiKey = opts?.apiKey;
  }

  // The catalog spec of a model, else a permissive generic one; in: the registry, out: a ModelSpec.
  getModel(modelId: string): ModelSpec | undefined {
    const clean = cleanModelId(this.prefix, modelId);
    return (
      getModelFromCatalog(this.id, modelId) ||
      getModelFromCatalog(this.id, clean) ||
      this.models.find((m) => m.id === modelId || m.id === clean) ||
      createGenericModelSpec(this.id, clean)
    );
  }

  // This provider's endpoint for one request of `modelId` (named in the missing-URL hint); in: generate/stream, out: resolveBaseUrl.
  private baseUrl(options: ProviderRequestOptions | undefined, modelId: string): string {
    return resolveBaseUrl(this.prefix, this.configuredBaseUrl, options, modelId);
  }

  /** Which of `opts` differs from what this provider was created with (`undefined` = none): the registry never changes a provider. Internal. */
  differentOption(opts: { baseUrl?: string; apiKey?: string }): "baseUrl" | "apiKey" | undefined {
    if (opts.baseUrl !== undefined && opts.baseUrl !== this.configuredBaseUrl) return "baseUrl";
    if (opts.apiKey !== undefined && opts.apiKey !== this.configuredApiKey) return "apiKey";
    return undefined;
  }

  // This provider's key for one request; in: requireApiKey, out: resolveApiKey.
  private apiKey(options?: ProviderRequestOptions): string | undefined {
    return resolveApiKey(this.prefix, this.configuredApiKey, options);
  }

  // The key, where a missing one only throws for non-local endpoints (loopback and LAN may omit it); in: generate/stream, out: the key or undefined.
  private requireApiKey(baseUrl: string, options?: ProviderRequestOptions): string | undefined {
    const key = this.apiKey(options);
    if (!key && !isLocalEndpoint(baseUrl)) {
      throw new ConfigError(
        `[Agent Accelerator] Missing API key for "${this.prefix}". Set ${envPrefixOf(this.prefix)}_API_KEY or pass apiKey. (Local endpoints may omit the key.)`
      );
    }
    return key;
  }

  // Builds the Chat request (messages, tools, tool_choice, generation controls, response_format, stream usage) and warns+drops what a strict endpoint cannot take; in: generate/stream, out: the body.
  private async buildBody(
    modelId: string,
    context: ProviderContext,
    options: ProviderRequestOptions | undefined,
    tools: StandardToolDeclaration[] | undefined,
    stream: boolean
  ): Promise<ChatRequestBody> {
    warnThinkingDropped(this.prefix, options?.thinking, `${this.prefix}/${modelId}`);
    if (options?.serviceTier) {
      emitProviderWarning({
        provider: this.prefix,
        capability: "service tier",
        requested: `${options.serviceTier} (${this.prefix}/${modelId})`,
        reason:
          "custom OpenAI-compatible endpoints define no service-tier primitive, and strict endpoints reject unknown body properties.",
        fallback: "standard routing (no service_tier payload is sent)",
      });
    }
    // Strict endpoints reject unknown body fields: implicit caching only.
    resolveCache(this.prefix, options?.cache, ["implicit"], `${this.prefix}/${modelId}`);
    warnIgnoredMediaResolution(this.prefix, context.messages, `${this.prefix}/${modelId}`);
    warnIgnoredVideoProcessing(this.prefix, context.messages, `${this.prefix}/${modelId}`);
    warnIgnoredToolMedia(this.prefix, context.messages, `${this.prefix}/${modelId}`);

    // Structured outputs: native `response_format` when supported, else
    // emulated via system prompt (strict endpoints would 400 on json_schema
    // for catalog `structured_output: false` models).
    let effectiveContext = context;
    let outputEmulated = false;
    let outputSpec: import("../types/model.ts").StructuredOutputSpec | undefined;
    try {
      outputSpec = normalizeStructuredOutput(options?.output);
    } catch {
      outputSpec = undefined;
    }
    if (outputSpec && !modelSupportsStructuredOutput(this.prefix, modelId)) {
      outputEmulated = true;
      effectiveContext = {
        ...context,
        systemPrompt: augmentSystemPromptWithStructuredOutput(
          context.systemPrompt,
          outputSpec,
          options?.prompts?.structuredOutput
        ),
      };
      emitProviderWarning({
        provider: this.prefix,
        capability: "structured output",
        requested: `${outputSpec.name} (${this.prefix}/${modelId})`,
        reason:
          "the catalog reports structured_output: false for this model, so native response_format is unsupported.",
        fallback: "emulated JSON instruction + client validation (no response_format is sent)",
      });
    }
    const messages = await fullHistoryMessages(
      effectiveContext,
      { provider: this.prefix, id: modelId },
      options?.prompts?.toolBridge,
      {
        signal: options?.signal,
        fetch: options?.fetch,
      }
    );
    const body: ChatRequestBody = {
      model: modelId,
      messages,
      ...(stream ? { stream: true } : {}),
    };
    const compatTools = toCompatTools(tools);
    if (compatTools) body.tools = compatTools;
    // Standard Chat Completions generation fields, only when the caller set them.
    Object.assign(body, mapGenerationParamsToChat(options));
    const toolChoice = mapToolChoiceToOpenAI(options?.toolChoice, this.prefix);
    if (toolChoice !== undefined) {
      // Chat Completions nests pinned names under `function`; the canonical
      // mapper emits the flat Responses shape, so normalize here.
      body.tool_choice =
        typeof toolChoice === "object" && "name" in toolChoice && !("function" in toolChoice)
          ? { type: "function", function: { name: (toolChoice as { name: string }).name } }
          : (toolChoice as ChatRequestBody["tool_choice"]);
    }
    // Structured outputs use the standard Chat Completions `response_format`
    // (safe on strict endpoints). Skipped when emulated (instruction already
    // in messages). No reasoning / service_tier / session /
    // cache body primitives: strict endpoints reject unknown properties.
    // Affinity stays headers-only.
    if (outputSpec && !outputEmulated) {
      try {
        const mapped = mapOutputToCompatChat(outputSpec);
        if (mapped) body.response_format = mapped.response_format;
      } catch {
        // why: invalid output shapes fail fast at Agent construction/loop validation.
      }
    }
    // Request usage on streams where supported so terminal accounting
    // arrives on the final chunk. Strict servers that reject unknown fields
    // opt out via the `compat.no_stream_options` setting; an explicit per-call
    // `streamOptions: false` in the request options also skips it.
    if (stream) {
      const noStreamOptions = options?.streamOptions === false || compatSetting().no_stream_options === true;
      if (!noStreamOptions) {
        body.stream_options = { include_usage: true };
      }
    }
    return body;
  }

  // Fetch options with session-affinity headers (unless opted out), JSON content type and the Bearer key; in: doFetch and stream, out: RequestInit.
  private requestInit(
    body: ChatRequestBody,
    options: ProviderRequestOptions | undefined,
    apiKey: string | undefined,
    sessionId: string | undefined,
    signal?: AbortSignal
  ): RequestInit {
    const headers: Record<string, string> = buildSessionHeaders(this.prefix, options?.headers, sessionId);
    // Strict-endpoint opt-out (pi sendSessionAffinityHeaders pattern):
    // the `compat.no_session_headers` setting or per-call `sendSessionHeaders:false`
    // drops affinity headers that trigger CORS preflights / strict 400s.
    // Body `session_id` is already omitted on compat (headers-only affinity).
    const noAffinity = options?.sendSessionHeaders === false || compatSetting().no_session_headers === true;
    if (noAffinity) {
      for (const k of Object.keys(headers)) {
        const lower = k.toLowerCase();
        if (lower === "x-session-id" || lower === "x-client-request-id" || lower === "session_id") {
          delete headers[k];
        }
      }
    }
    setHeaderCaseInsensitive(headers, "Content-Type", "application/json");
    if (apiKey && apiKey !== "unused") setHeaderCaseInsensitive(headers, "Authorization", `Bearer ${apiKey}`);
    return { method: "POST", headers, body: JSON.stringify(body), signal };
  }

  // One HTTP call under the request timeout, returning status, headers and body text; in: generate, out: the raw reply.
  private async doFetch(
    url: string,
    body: ChatRequestBody,
    options: ProviderRequestOptions | undefined,
    apiKey: string | undefined,
    sessionId: string | undefined,
    signal?: AbortSignal
  ): Promise<{ status: number; statusText: string; headers: Record<string, string>; text: string }> {
    const { signal: effective, cleanup } = combinedSignal(signal, timeoutFor(options));
    try {
      const res = await (options?.fetch ?? fetch)(url, this.requestInit(body, options, apiKey, sessionId, effective));
      const text = await readTextCapped(res, CHAT_REPLY_LIMIT);
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headers[k] = v;
      });
      return { status: res.status, statusText: res.statusText, headers, text };
    } finally {
      cleanup();
    }
  }

  // Throws a concise provider error (status, code, Retry-After, key hint) for a non-2xx reply; in: generate and stream, out: nothing or a thrown error.
  private throwIfError(
    status: number,
    url: string,
    bodyText: string,
    modelId: string,
    headers?: Record<string, string>
  ): void {
    if (status >= 200 && status < 300) return;
    const { message, code, errorType, raw } = readErrorPayload(bodyText);
    const hint =
      status === 401
        ? ` Check ${envPrefixOf(this.prefix)}_API_KEY (no quotes/spaces, correct provider) and that the key is loaded (bun --env-file=.env.local).`
        : "";
    const fullMessage = `${message}${hint}`;
    const err: Record<string, unknown> & Error = new Error(fullMessage) as Record<string, unknown> & Error;
    (err as Record<string, unknown>)["statusCode"] = status;
    (err as Record<string, unknown>)["status"] = status;
    (err as Record<string, unknown>)["responseBody"] = bodyText.slice(0, 500);
    (err as Record<string, unknown>)["url"] = url.split("?")[0];
    (err as Record<string, unknown>)["data"] = { error: { message: fullMessage } };
    if (code !== undefined) (err as Record<string, unknown>)["code"] = code;
    if (errorType) (err as Record<string, unknown>)["errorType"] = errorType;
    if (raw) (err as Record<string, unknown>)["raw"] = raw;
    const retryAfterMs = parseRetryAfterMs(headers);
    if (retryAfterMs !== undefined) (err as Record<string, unknown>)["retryAfterMs"] = retryAfterMs;
    throw toConciseProviderError(err, this.prefix, modelId);
  }

  // Non-streaming turn as one retried JSON request; in: runAgentLoop, out: ProviderGenerateResult.
  async generate(
    model: string | ModelSpec,
    context: ProviderContext,
    options?: ProviderRequestOptions
  ): Promise<ProviderGenerateResult> {
    const startTime = Date.now();
    const clean = cleanModelId(this.prefix, model);
    // Fail fast before any network call when the catalog knows the model
    // lacks the requested modality. Unknown models skip the guard; the
    // endpoint verdict surfaces concisely. Cheap local checks run first.
    context = readable(context, this.prefix, clean, options);
    const baseUrl = this.baseUrl(options, clean);
    const apiKey = this.requireApiKey(baseUrl, options);
    const url = `${baseUrl}/chat/completions`;
    const sessionId = options?.sessionId;
    const tools = options?.tools as StandardToolDeclaration[] | undefined;
    const body = await this.buildBody(clean, context, options, tools, false);

    const auditRaw: Record<string, string> = {
      ...buildSessionHeaders(this.prefix, options?.headers, sessionId),
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: "[REDACTED]" } : {}),
    };
    const rawRequest = {
      url,
      method: "POST",
      headers: redactedHeaders(auditRaw),
      body,
    };

    const doCall = async (): Promise<ProviderGenerateResult> => {
      const res = await this.doFetch(url, body, options, apiKey, sessionId, options?.signal);
      this.throwIfError(res.status, url, res.text, clean, res.headers);
      return readWholeReply(res, this.prefix, clean, options?.stateKey ?? sessionId, startTime, rawRequest);
    };

    try {
      return await withRetries(doCall, {
        ...retryOptionsFrom(options),
        signal: options?.signal,
        label: { providerId: this.prefix, modelId: clean },
      });
    } catch (err) {
      if (err instanceof Error && (err as { name?: string }).name === "AbortError") throw err;
      throw err;
    }
  }

  // Streaming turn over SSE: assembles text, reasoning, tool calls and usage, retrying only before the first byte; in: streamAgentLoop, out: an AssistantMessageEventStream.
  stream(
    model: string | ModelSpec,
    context: ProviderContext,
    options?: ProviderRequestOptions
  ): AssistantMessageEventStream {
    const eventStream = new AssistantMessageEventStream();
    const startTime = Date.now();
    const prefix = this.prefix;
    const clean = cleanModelId(this.prefix, model);

    const { linked, release } = linkStreamAbort(eventStream, options?.signal);

    (async () => {
      try {
        context = readable(context, prefix, clean, options);
        const baseUrl = this.baseUrl(options, clean);
        const apiKey = this.requireApiKey(baseUrl, options);
        const url = `${baseUrl}/chat/completions`;
        const sessionId = options?.sessionId;
        const tools = options?.tools as StandardToolDeclaration[] | undefined;
        const body = await this.buildBody(clean, context, options, tools, true);

        const streamAuditRaw: Record<string, string> = {
          ...buildSessionHeaders(prefix, options?.headers, sessionId),
          "Content-Type": "application/json",
          ...(apiKey ? { Authorization: "[REDACTED]" } : {}),
        };
        const rawRequest = {
          url,
          method: "POST",
          headers: redactedHeaders(streamAuditRaw),
          body,
        };

        const streamTimeoutMs = timeoutFor(options);
        // Transient failures (429/5xx/network) are retried here, before the
        // first byte; once the stream is live it is never retried.
        const opened = await openStreamResponse({
          fetchOnce: () =>
            withAbortTimer(linked, streamTimeoutMs, (signal) =>
              (options?.fetch ?? fetch)(url, this.requestInit(body, options, apiKey, sessionId, signal))
            ),
          onHttpError: (r, text) => this.throwIfError(r.status, url, text, clean, headersToRecord(r.headers)),
          noBodyError: () =>
            toConciseProviderError(new Error("OpenAI-compatible streaming response had no body"), prefix, clean),
          readPlainReply: (r, text) =>
            readWholeReply(
              { status: r.status, statusText: r.statusText, headers: headersToRecord(r.headers), text },
              prefix,
              clean,
              options?.stateKey ?? sessionId,
              startTime,
              rawRequest
            ),
          retry: retryOptionsFrom(options),
          signal: linked.signal,
          label: { providerId: prefix, modelId: clean },
        });
        if ("plain" in opened) {
          eventStream.push({ type: "start", raw: { request: rawRequest } } as never);
          endWithPlainReply(eventStream, opened.plain);
          return;
        }
        const res = opened;
        const responseHeaders: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          responseHeaders[k] = v;
        });
        const responseMeta: Record<string, unknown> & {
          status: number;
          statusText: string;
          headers: Record<string, string>;
        } = { status: res.status, statusText: res.statusText, headers: responseHeaders };
        eventStream.push({ type: "start", raw: { request: rawRequest } } as never);

        let text = "";
        let thinking = "";
        let reasoningContent = "";
        // Tool calls keyed by choice index: { id, name, startArgs, deltaArgs }.
        const calls = new Map<number, { id: string; name: string; startArgs: string; deltaArgs: string }>();
        let lastToolIndex = 0;
        const signatures = new Map<number, string>();
        let usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        let finishReason = "stop";
        let sawFinishReason = false;
        let sawUsage = false;
        let sawDone = false;
        let refusalSeen = false;
        let badFrames = 0;
        let responseId: string | undefined;
        let completedBody: unknown = undefined;
        const handleMessage = (data: string): void => {
          if (!data) return;
          if (data === "[DONE]") {
            sawDone = true;
            sawFinishReason = sawFinishReason || completedBody !== undefined || sawUsage;
            return;
          }
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(data) as Record<string, unknown>;
          } catch {
            badFrames += 1;
            return;
          }
          // Mid-stream provider error: top-level `error`, HTTP stays 200.
          // Must surface — resolving empty success hides it.
          const sent = msg["error"];
          const errorText = typeof sent === "string" ? sent.trim() : ""; // some servers send `error` as plain text
          const topError = (sent && typeof sent === "object" ? sent : errorText ? {} : undefined) as
            | { message?: string; code?: string | number }
            | undefined;
          if (topError) {
            const message =
              errorText ||
              (typeof topError.message === "string" && topError.message
                ? topError.message
                : "OpenAI-compatible streaming error");
            const failure: Record<string, unknown> & Error = new Error(message) as Record<string, unknown> & Error;
            if (topError.code !== undefined) failure["code"] = topError.code;
            const status = errorCodeStatus(topError.code); // a rate limit or an overload in the stream is retried
            if (status !== undefined) failure["statusCode"] = status;
            failure["url"] = url;
            throw toConciseProviderError(failure, prefix, clean);
          }
          if (typeof msg["id"] === "string" && !responseId) {
            responseId = msg["id"] as string;
          }
          const choice =
            (Array.isArray(msg["choices"]) ? (msg["choices"] as Record<string, unknown>[])[0] : undefined) ?? {};
          const delta = (choice["delta"] as Record<string, unknown>) ?? {};
          // Text delta (content-free accounting frames carry "" — ignored).
          // Refusal deltas surface as text with a `refusal` finish.
          const deltaRefusal = delta["refusal"];
          if (typeof deltaRefusal === "string" && deltaRefusal) {
            text += deltaRefusal;
            refusalSeen = true;
            eventStream.push({ type: "text_delta", delta: deltaRefusal, partialText: text });
          }
          const deltaParts = readContentParts(delta["content"]);
          if (deltaParts.text) {
            text += deltaParts.text;
            eventStream.push({ type: "text_delta", delta: deltaParts.text, partialText: text });
          }
          // Tolerated reasoning deltas (deepseek-style, or Mistral `thinking` content parts): display-only, except `reasoning_content` kept for tool-loop replay.
          if (typeof delta["reasoning_content"] === "string" && delta["reasoning_content"]) {
            reasoningContent += delta["reasoning_content"];
          }
          const thought = reasoningParts(delta).join("") || deltaParts.thinking.join("");
          if (thought) {
            thinking += thought;
            eventStream.push({ type: "thinking_delta", thinkingDelta: thought, partialThinking: thinking });
          }
          // Tool-call deltas accumulate per choice index. A piece without one continues the last call (defaulting to
          // calls.size would fork phantom calls), unless it carries a new id: then it starts the next call.
          const deltaCalls = delta["tool_calls"];
          if (Array.isArray(deltaCalls)) {
            for (const tc of deltaCalls) {
              const entry = tc as {
                index?: number;
                id?: string;
                type?: string;
                function?: { name?: string; arguments?: string | Record<string, unknown> };
                extra_content?: { google?: { thought_signature?: string } };
              };
              const index = (lastToolIndex = streamedCallIndex(entry, calls, lastToolIndex));
              const sig = entry.extra_content?.google?.thought_signature;
              if (typeof sig === "string" && sig) signatures.set(index, sig);
              const existing = calls.get(index);
              if (existing) {
                if (entry.id) existing.id = entry.id;
                if (entry.function?.name) existing.name = entry.function.name;
                const text = argumentsText(entry.function?.arguments); // some servers send an object, not text
                if (text !== undefined) existing.deltaArgs += text;
              } else {
                calls.set(index, {
                  id: entry.id || "",
                  name: entry.function?.name || "unknown",
                  startArgs: "",
                  deltaArgs: argumentsText(entry.function?.arguments) ?? "",
                });
              }
            }
          }
          // Terminal accounting: finish_reason repeats on the usage chunk.
          if (typeof choice["finish_reason"] === "string" && choice["finish_reason"]) {
            const fr = choice["finish_reason"] as string;
            if (fr === "error") throw finishReasonError(prefix, clean, url, "The stream");
            finishReason = fr;
            sawFinishReason = true;
          }
          const chunkUsage = msg["usage"] as ChatResponse["usage"] | undefined;
          if (chunkUsage) {
            usage = mapUsage(chunkUsage);
            sawUsage = true;
            completedBody = completedBody ?? msg;
            eventStream.push({ type: "usage", usage });
          }
        };

        await readSseData(res.body, linked, eventStream, handleMessage);

        const toolCalls: ToolCallRecord[] = [];
        for (const [index, c] of calls) {
          const parsed = parseStreamedToolArguments(c.startArgs, c.deltaArgs);
          const args = argumentsUnlessCut(parsed, !!(c.startArgs + c.deltaArgs).trim(), finishReason);
          const sig = signatures.get(index);
          const record: ToolCallRecord = {
            id: c.id && !c.id.includes("|") && c.id.length <= 40 ? c.id : clampToolCallId(c.id || newToolCallId()),
            name: c.name,
            arguments: args,
            rawArguments: selectRawArguments(c.startArgs, c.deltaArgs),
            ...withCompatSignature(sig),
          } as ToolCallRecord;
          toolCalls.push(record);
          eventStream.push({ type: "tool_call_complete", toolCall: record });
        }

        // Did the stream really end? Read before the tool-call and refusal overrides below, which also set sawFinishReason.
        const hasTerminal = completedBody !== undefined || sawFinishReason || sawUsage;
        noteProviderTurn(options?.stateKey ?? sessionId, prefix);
        if (toolCalls.length > 0) {
          finishReason = toolTurnFinishReason(finishReason, toolCalls);
          sawFinishReason = true;
        } else if (refusalSeen && finishReason !== "content_filter") {
          finishReason = "refusal";
          sawFinishReason = true;
        }

        // Terminal-state guard — fail `incomplete_stream` (retryable)
        // instead of resolving empty success, whatever the content type.
        const cleanThinking = thinking.replace(/\n{3,}/g, "\n\n").trim();
        const incomplete = incompleteStreamCheck({
          provider: prefix,
          modelId: clean,
          hasTerminal,
          empty: !text && !cleanThinking && toolCalls.length === 0,
          unfinishedCall: hasUnfinishedToolCall(calls.values(), toolCalls),
          cut: !sawDone,
        });
        if (incomplete) {
          eventStream.fail(incomplete);
          return;
        }
        const finalThoughtSignature = toolCalls.map((c) => c.thoughtSignature).find(Boolean);
        const finalResponse = new AgentResponse({
          text,
          thinking: cleanThinking || undefined,
          ...(reasoningContent ? { providerSteps: { provider: prefix, steps: [reasoningContent] } } : {}),
          thoughtSignature: finalThoughtSignature,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          usage,
          finishReason,
          responseId,
          model: clean,
          provider: prefix as ProviderId,
          raw: {
            request: rawRequest,
            response: { ...responseMeta, body: completedBody, badFrames },
          },
          durationMs: Date.now() - startTime,
        });
        eventStream.push({ type: "done", delta: "", usage, finishReason, responseId });
        eventStream.end(finalResponse);
      } catch (err: unknown) {
        failStream(eventStream, linked, err);
      } finally {
        release();
      }
    })();

    return eventStream;
  }
}

/**
 * Creates a custom OpenAI-compatible provider backed by native REST.
 * @example `const provider = createOpenAICompatibleProvider("groq", { baseUrl: "https://api.groq.com/openai/v1" });`
 */
export function createOpenAICompatibleProvider(
  prefix: string,
  opts?: CustomProviderOptions
): OpenAICompatibleChatProvider {
  return new OpenAICompatibleChatProvider(prefix, opts);
}
/** Backward-compatible alias for {@link createOpenAICompatibleProvider}. @example `createCustomProvider("ollama")` */
export const createCustomProvider: typeof createOpenAICompatibleProvider = createOpenAICompatibleProvider;
/** Backward-compatible class alias for {@link OpenAICompatibleChatProvider}. @example `new CustomProvider("ollama")` */
export const CustomProvider: typeof OpenAICompatibleChatProvider = OpenAICompatibleChatProvider;
