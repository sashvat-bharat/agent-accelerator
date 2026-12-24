// Pre-flight checks of a request's input parts against the model's catalog modalities. They run before any network call,
// in the adapters, so `utils/` never has to import the catalog.
import type { ContentPart, Message, ProviderContext } from "../types/message.ts";
import { DEFAULT_PROMPTS, fillPrompt } from "../prompts/prompts.ts";
import { getModelFromCatalog } from "../models/catalog.ts";
import { ValidationError } from "../types/errors.ts";
import { dig, displayModel } from "../utils/errors.ts";
import { inferMimeType, sniffMimeType } from "../utils/media.ts";
import { base64ToBytes, looksLikeBase64 } from "../utils/base64.ts";
import { bareMime } from "./shared.ts";

const PART_TO_MODALITY: Record<string, "image" | "audio" | "video"> = {
  image: "image",
  audio: "audio",
  video: "video",
};

// What a `file` part holds, told without reading a file or downloading a link: its `mimeType`, a data URL's type, the ending of its filename or path, or the first bytes of inline data; undefined when none says; in: needsPdfInput, out: a bare MIME type.
function fileTypeOf(part: unknown): string | undefined {
  const given = bareMime(dig(part, "mimeType") as string | undefined);
  if (given && given !== "application/octet-stream") return given;
  const name = dig(part, "filename");
  const byName = typeof name === "string" ? inferMimeType(name, "") : "";
  if (byName) return byName;
  const raw: unknown = dig(part, "file");
  if (raw instanceof Uint8Array) return sniffMimeType(raw);
  if (raw instanceof ArrayBuffer) return sniffMimeType(new Uint8Array(raw, 0, Math.min(raw.byteLength, 64)));
  if (typeof raw !== "string") return undefined;
  if (raw.startsWith("data:")) return bareMime(raw.slice(5, raw.search(/[;,]/)));
  if (looksLikeBase64(raw)) {
    const head = raw.replace(/\s/g, "").slice(0, 64);
    return sniffMimeType(base64ToBytes(head.slice(0, head.length - (head.length % 4))));
  }
  return inferMimeType(raw, "") || undefined; // a path or a link: its ending
}

// True when a `file` part needs the model's document ("pdf") input: a PDF, or a file whose type cannot be told before it is read (as before); a text or CSV file needs only text; in: the modality walk, out: a boolean.
function needsPdfInput(part: unknown): boolean {
  const type = fileTypeOf(part);
  return type === undefined || type === "application/pdf";
}

// Adds the input modalities `parts` need to `needed`, including the media a tool returned inside its result; in: assertModalitiesSupported, out: the set.
function collectModalities(parts: unknown[], needed: Set<string>): void {
  for (const part of parts) {
    const kind = String(dig(part, "type"));
    const mapped = Object.hasOwn(PART_TO_MODALITY, kind) ? PART_TO_MODALITY[kind] : undefined; // "constructor" is not a part type
    if (mapped) needed.add(mapped);
    else if (kind === "file" && needsPdfInput(part)) needed.add("pdf");
    else if (kind === "tool_result") {
      const inner: unknown = dig(part, "parts");
      if (Array.isArray(inner)) collectModalities(inner, needed);
    }
  }
}

// The inputs the catalog says a model reads, or undefined for a model it does not know; in: the checks below, out: the list.
function inputsOf(providerId: string, modelId: string): readonly string[] | undefined {
  try {
    return getModelFromCatalog(providerId, modelId)?.modalities?.input;
  } catch {
    return undefined; // why: a catalog problem makes the model "unknown", and the call goes ahead.
  }
}

/**
 * Fails fast — before any network call — when the catalog knows the model
 * lacks a requested input modality (image/audio/video/document, also inside
 * tool results; only a PDF file, or a file of unknown type, needs the document
 * input; files are not checked on OpenRouter, which parses them for any model). Unknown
 * models (custom providers, dynamic routers) are skipped: the provider
 * verdict stands and surfaces via toConciseProviderError instead. Throws a `ValidationError`.
 */
export function assertModalitiesSupported(context: ProviderContext, providerId: string, modelId: string): void {
  const needed = new Set<string>();
  for (const msg of context.messages) {
    const content: unknown = dig(msg, "content");
    if (Array.isArray(content)) collectModalities(content, needed);
  }
  // OpenRouter reads a file with the model's native support or its own parser, so the catalog's "pdf" flag never gates a file there.
  if (providerId === "openrouter") needed.delete("pdf");
  if (needed.size === 0) return;
  const supported = inputsOf(providerId, modelId);
  if (!supported) return;
  const missing = [...needed].filter((k) => !supported.includes(k));
  if (missing.length === 0) return;
  throw new ValidationError(
    `[${displayModel(providerId, modelId)}] unsupported ${missing.join("+")} input (supports: ${supported.join(", ") || "text"}). Use a capable model or drop the ${missing.join("+")} part.`,
    { provider: providerId, model: modelId }
  );
}

/**
 * Rejects `video` parts on the OpenAI Responses transport.
 *
 * That wire has no video shape — only `input_text`/`input_image`/`input_file`
 * exist in either vendor's Responses docs — so a video part sent as
 * `input_file` lands in the router's document parser and 400s confusingly
 * (`Failed to parse the file ... Provide a PDF document`, observed live under
 * the old OpenRouter Responses skin despite the catalog `video` flag, which is
 * chat-transport oriented). Fail fast with
 * a clear one-liner instead; video stays Gemini-only, and OpenRouter Chat
 * Completions carries `video_url` natively (no guard there). Throws a `ValidationError`.
 */
export function assertNoVideoPartsOnResponses(context: ProviderContext, providerId: string, modelId: string): void {
  let hasVideo = false;
  for (const msg of context.messages) {
    const content: unknown = dig(msg, "content");
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (dig(part, "type") === "video") {
        hasVideo = true;
        break;
      }
    }
    if (hasVideo) break;
  }
  if (!hasVideo) return;
  let supported = "text, image";
  try {
    const known = getModelFromCatalog(providerId, modelId)?.modalities?.input;
    // List transport-usable modalities only: `video` is excluded even when
    // the catalog flags it, since this error exists precisely because the
    // Responses wire cannot carry it (listing it as "supported" would
    // contradict the rejection).
    if (known && known.length > 0) supported = known.filter((m) => m !== "video").join(", ") || "text";
  } catch {
    // why: a catalog problem makes the model "unknown", and this call goes ahead.
  }
  throw new ValidationError(
    `[${displayModel(providerId, modelId)}] unsupported video input (the Responses API accepts text/image/file only; supports: ${supported}). Use a video-capable model (e.g. google/gemini-*) or drop the video part.`,
    { provider: providerId, model: modelId }
  );
}

// The same parts with each one the model cannot read swapped for a note, also inside tool results; in: a message's parts and the test, out: the same array when nothing was swapped.
function withNotes(
  parts: ContentPart[],
  cannotRead: (part: ContentPart) => string | undefined,
  note: string
): ContentPart[] {
  let changed = false;
  const out = parts.map((part): ContentPart => {
    if (part.type === "tool_result" && part.parts) {
      const inner = withNotes(part.parts, cannotRead, note);
      if (inner === part.parts) return part;
      changed = true;
      return { ...part, parts: inner };
    }
    const kind = cannotRead(part);
    if (!kind) return part;
    changed = true;
    return { type: "text", text: fillPrompt(note, { kind }) };
  });
  return changed ? out : parts;
}

/**
 * The context a request can be built from. The new input (the last message, with the tool results right before it) goes to
 * `check`, which throws for what the model cannot read. In the turns already answered, such media becomes a note instead,
 * so a switch to a model that reads less does not end the conversation. The history itself is not changed.
 */
export function readableContext(
  context: ProviderContext,
  providerId: string,
  modelId: string,
  options: {
    check: (newInput: ProviderContext) => void;
    note?: string;
    /** Kinds this adapter's wire cannot carry, whatever the model reads. */
    wire?: ReadonlyArray<"video" | "file">;
  }
): ProviderContext {
  const { messages } = context;
  let from = Math.max(0, messages.length - 1);
  while (from > 0 && messages[from - 1]?.role === "tool") from--;
  options.check({ ...context, messages: messages.slice(from) });

  const supported = inputsOf(providerId, modelId);
  const wire = new Set<string>(options.wire);
  // What this part is, when the model or the wire cannot take it; in: one part, out: its kind, or undefined to keep it.
  const cannotRead = (part: ContentPart): string | undefined => {
    const kind =
      part.type === "file"
        ? needsPdfInput(part)
          ? "pdf"
          : "file"
        : Object.hasOwn(PART_TO_MODALITY, part.type)
          ? part.type
          : undefined;
    if (!kind) return undefined;
    if (wire.has(part.type)) return kind;
    if (!supported || kind === "file" || (kind === "pdf" && providerId === "openrouter")) return undefined;
    return supported.includes(kind as never) ? undefined : kind;
  };
  let changed = false;
  const older = messages.slice(0, from).map((m): Message => {
    if (!Array.isArray(m.content)) return m;
    const content = withNotes(m.content, cannotRead, options.note ?? DEFAULT_PROMPTS.mediaOmitted);
    if (content === m.content) return m;
    changed = true;
    return { ...m, content };
  });
  return changed ? { ...context, messages: [...older, ...messages.slice(from)] } : context;
}
