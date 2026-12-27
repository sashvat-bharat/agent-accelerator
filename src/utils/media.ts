// NOTE: no static node:fs import — it breaks browser bundles. Local file
// paths are loaded via a lazy dynamic import so browsers never resolve it.
import { bytesToBase64, base64ToBytes, looksLikeBase64 } from "./base64.ts";
import { MEDIA_INPUT_LIMIT } from "./body.ts";
import { beforeFirst } from "./text.ts";
import { redactUrlSecrets } from "./cache.ts";
import { fetchRemoteBytes } from "./safe-io.ts";
import { ValidationError } from "../types/errors.ts";

export interface NormalizedMedia {
  mimeType: string;
  base64Data: string;
  dataUrl: string;
}

/**
 * Detects MIME type from common file signatures or extensions
 */
/**
 * Infers a MIME type from a URL/path extension.
 *
 * @example `const mime = inferMimeType("photo.webp");`
 */
export function inferMimeType(input: string, fallback = "application/octet-stream"): string {
  const clean = beforeFirst(input.toLowerCase(), "?");
  if (clean.endsWith(".png")) return "image/png";
  if (clean.endsWith(".jpg") || clean.endsWith(".jpeg")) return "image/jpeg";
  if (clean.endsWith(".webp")) return "image/webp";
  if (clean.endsWith(".gif")) return "image/gif";
  if (clean.endsWith(".heic")) return "image/heic";
  if (clean.endsWith(".heif")) return "image/heif";
  if (clean.endsWith(".avif")) return "image/avif";
  if (clean.endsWith(".mp3")) return "audio/mp3";
  if (clean.endsWith(".wav")) return "audio/wav";
  if (clean.endsWith(".ogg")) return "audio/ogg";
  if (clean.endsWith(".flac")) return "audio/flac";
  if (clean.endsWith(".m4a")) return "audio/m4a";
  if (clean.endsWith(".aac")) return "audio/aac";
  if (clean.endsWith(".aiff") || clean.endsWith(".aif")) return "audio/aiff";
  if (clean.endsWith(".mpeg") || clean.endsWith(".mpg")) return "video/mpeg";
  if (clean.endsWith(".mp4")) return "video/mp4";
  if (clean.endsWith(".webm")) return "video/webm";
  if (clean.endsWith(".mov")) return "video/quicktime";
  if (clean.endsWith(".pdf")) return "application/pdf";
  if (clean.endsWith(".txt")) return "text/plain";
  if (clean.endsWith(".csv")) return "text/csv";
  if (clean.endsWith(".md")) return "text/markdown";
  return fallback;
}

// True when the bytes spell `text` at `start`; in: sniffMimeType, out: a boolean.
const ascii = (bytes: Uint8Array, start: number, text: string): boolean =>
  bytes.length >= start + text.length && [...text].every((ch, i) => bytes[start + i] === ch.charCodeAt(0));

// The brands of an ISO media file (`ftyp` box at the start): the major brand, then the compatible ones the box lists; in: sniffMimeType, out: four-character brands.
function ftypBrands(bytes: Uint8Array): string[] {
  const boxSize = (((bytes[0] ?? 0) << 24) | ((bytes[1] ?? 0) << 16) | ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)) >>> 0;
  const end = Math.min(bytes.length, boxSize, 256);
  const brand = (at: number): string =>
    String.fromCharCode(bytes[at] ?? 0, bytes[at + 1] ?? 0, bytes[at + 2] ?? 0, bytes[at + 3] ?? 0);
  const brands = [brand(8)];
  for (let at = 16; at + 4 <= end; at += 4) brands.push(brand(at)); // bytes 12-15 are the minor version
  return brands;
}

// The still-image type an ISO media file declares (HEIC, HEIF, AVIF photos share the `ftyp` header of MP4), else undefined; in: sniffMimeType, out: a MIME type.
function ftypImageType(bytes: Uint8Array): string | undefined {
  const [major = "", ...compatible] = ftypBrands(bytes);
  if (major === "avif" || major === "avis") return "image/avif";
  if (["heic", "heix", "heim", "heis", "hevc", "hevx"].includes(major)) return "image/heic";
  if (major === "mif1" || major === "msf1")
    return compatible.includes("avif") || compatible.includes("avis") ? "image/avif" : "image/heif";
  return undefined;
}

/**
 * Identifies common image/audio/video/document formats from their magic bytes.
 * Used when no MIME type was supplied (raw bytes, base64, extension-less or
 * `application/octet-stream` downloads) so providers receive a real type
 * instead of a generic one they would reject.
 *
 * @example `sniffMimeType(pngBytes) // "image/png"`
 */
export function sniffMimeType(bytes: Uint8Array): string | undefined {
  if (bytes.length < 4) return undefined;
  if (bytes[0] === 0x89 && ascii(bytes, 1, "PNG")) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(bytes, 0, "GIF8")) return "image/gif";
  if (ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WEBP")) return "image/webp";
  if (ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WAVE")) return "audio/wav";
  if (ascii(bytes, 0, "%PDF")) return "application/pdf";
  if (ascii(bytes, 0, "OggS")) return "audio/ogg";
  if (ascii(bytes, 0, "fLaC")) return "audio/flac";
  if (ascii(bytes, 0, "FORM") && ascii(bytes, 8, "AIF")) return "audio/aiff";
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xf6) === 0xf0) return "audio/aac"; // ADTS: sync bits plus layer 00 (MP3 frames have a non-zero layer)
  if (ascii(bytes, 0, "ID3") || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)) return "audio/mp3";
  if (ascii(bytes, 4, "ftyp"))
    return (
      ftypImageType(bytes) ??
      (ascii(bytes, 8, "M4A") || ascii(bytes, 8, "M4B")
        ? "audio/m4a"
        : ascii(bytes, 8, "qt")
          ? "video/quicktime"
          : "video/mp4")
    );
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0xba) return "video/mpeg"; // MPEG program stream
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "video/webm";
  return undefined;
}

const GENERIC_MIME = new Set(["", "application/octet-stream", "binary/octet-stream"]);

/** Picks the best MIME type: explicit hint, then a specific candidate, then magic bytes, then the fallback. */
function resolveMime(
  explicit: string | undefined,
  candidate: string | null | undefined,
  bytes: Uint8Array,
  fallback: string
): string {
  if (explicit) return explicit;
  const specific =
    candidate && !GENERIC_MIME.has(beforeFirst(candidate, ";").trim().toLowerCase()) ? candidate : undefined;
  return specific || sniffMimeType(bytes) || candidate || fallback;
}

/** Magic-byte sniff of a base64 payload from its first bytes only (no full decode). */
function sniffBase64(b64: string): string | undefined {
  try {
    const head = b64.replace(/\s/g, "").slice(0, 32);
    return sniffMimeType(base64ToBytes(head.slice(0, head.length - (head.length % 4))));
  } catch {
    return undefined;
  }
}

/** How the SDK downloads a media URL: the caller's abort signal and `fetch` (an Agent's own, a proxy or a test mock; the global `fetch` when unset). */
export interface MediaDownload {
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

/**
 * Normalizes a path, URL, data URL, base64 string, or binary value into media payloads. A URL is downloaded with
 * `download.fetch` and stops when `download.signal` aborts.
 *
 * @example `const image = await normalizeMediaInput("https://example.com/photo.png");`
 */
export async function normalizeMediaInput(
  input: string | Uint8Array | ArrayBuffer,
  explicitMimeType?: string,
  download?: MediaDownload
): Promise<NormalizedMedia> {
  // 1. If input is ArrayBuffer or Uint8Array
  if (input instanceof Uint8Array || input instanceof ArrayBuffer) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const mimeType = resolveMime(explicitMimeType, undefined, bytes, "application/octet-stream");
    const base64Data = bytesToBase64(bytes);
    return {
      mimeType,
      base64Data,
      dataUrl: `data:${mimeType};base64,${base64Data}`,
    };
  }

  // 2. If input is data URL (base64 with optional params/line breaks, or non-base64 payload)
  if (typeof input === "string" && input.startsWith("data:")) {
    const comma = input.indexOf(",");
    if (comma === -1) {
      // Never read as a file path: the `fileAccess` check treats every "data:" string as inline data.
      throw new ValidationError(`Media data URL is missing a comma separator: ${input.slice(0, 80)}`);
    }
    const header = input.slice(5, comma);
    const rawPayload = input.slice(comma + 1);
    const parts = header
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    const isBase64 = parts.some((p) => p.toLowerCase() === "base64");
    const headerMime = parts.find((p) => p.toLowerCase() !== "base64" && p.includes("/"));
    if (isBase64) {
      const base64Data = rawPayload.replace(/\s+/g, "");
      if (base64Data) {
        const mimeType = explicitMimeType || headerMime || "text/plain";
        return {
          mimeType,
          base64Data,
          dataUrl: `data:${mimeType};base64,${base64Data}`,
        };
      }
      throw new ValidationError(`Media data URL has empty base64 payload: ${input.slice(0, 80)}`);
    }
    const mimeType = explicitMimeType || headerMime || "text/plain";
    let decodedText: string;
    try {
      decodedText = decodeURIComponent(rawPayload);
    } catch {
      decodedText = rawPayload;
    }
    const base64Data = bytesToBase64(new TextEncoder().encode(decodedText));
    return {
      mimeType,
      base64Data,
      dataUrl: `data:${mimeType};base64,${base64Data}`,
    };
  }

  // 3. If input is a remote HTTP URL (check before base64 to avoid misclassifying URL as base64)
  if (typeof input === "string" && (input.startsWith("http://") || input.startsWith("https://"))) {
    // Private, loopback and link-local hosts are refused (also by DNS and on every redirect hop) and the
    // download is size-capped; an intranet file is read by the caller and passed in as bytes or base64.
    const response = await fetchRemoteBytes(input, { signal: download?.signal, fetch: download?.fetch });
    if (!response.ok) {
      throw new ValidationError(`Failed to fetch media from URL: ${redactUrlSecrets(input)} (${response.statusText})`);
    }
    const buffer = response.bytes;
    const mimeType = resolveMime(explicitMimeType, response.contentType, buffer, inferMimeType(input));
    const base64Data = bytesToBase64(buffer);
    return {
      mimeType,
      base64Data,
      dataUrl: `data:${mimeType};base64,${base64Data}`,
    };
  }

  // 4. If input is already raw base64 string (stricter: length threshold + no file markers).
  // Note: `/` is a valid base64 character (RFC 4648 index 63), so it must NOT
  // exclude this path — POSIX file paths fail the base64 charset test below
  // on their own (`.`, `-`, short length). Only backslashes (Windows paths)
  // are excluded up front.
  if (typeof input === "string" && looksLikeBase64(input)) {
    // JPEG base64 begins with `/9j/`, so check disk existence before preferring base64 over a long path starting with `/` or `./`.
    const looksPathLike = input.startsWith("/") || input.startsWith("./");
    const existingFile = looksPathLike
      ? await import("node:fs")
          .then(({ promises: fs }) => fs.stat(input))
          .then((s) => s.isFile())
          .catch(() => false)
      : false;
    if (!existingFile) {
      const mimeType = explicitMimeType || sniffBase64(input) || "image/jpeg";
      const clean = input.replace(/\s/g, "");
      return {
        mimeType,
        base64Data: clean,
        dataUrl: `data:${mimeType};base64,${clean}`,
      };
    }
  }

  // 5. If input is local file path (Node only — browsers use data URLs / FileReader)
  if (typeof input === "string") {
    const { promises: fs } = await import("node:fs");
    const stat = await fs.stat(input).catch(() => undefined); // not a path at all (too long, missing): the fallback below decides
    if (stat && !stat.isFile())
      throw new ValidationError(`Media path is not a regular file (a folder, device or pipe): ${input.slice(0, 200)}`);
    if (stat && stat.size > MEDIA_INPUT_LIMIT)
      throw new ValidationError(
        `Media file is ${Math.ceil(stat.size / 1_000_000)} MB, over the ${MEDIA_INPUT_LIMIT / 1_000_000} MB the SDK reads itself; pass a link the provider fetches instead (a Files API uri, gs:// or a public URL): ${input.slice(0, 200)}`
      );
    try {
      const buffer = await fs.readFile(input);
      const byExtension = inferMimeType(input, "");
      const mimeType = resolveMime(explicitMimeType, byExtension, buffer, "application/octet-stream");
      const base64Data = bytesToBase64(buffer);
      return {
        mimeType,
        base64Data,
        dataUrl: `data:${mimeType};base64,${base64Data}`,
      };
    } catch {
      // S11: don't silently return path string as base64 (would 400). Re-check if it's actually base64 with "/"
      const trimmed = input.replace(/\s/g, ""); // base64 wrapped with spaces or tabs as well as line breaks
      if (looksLikeBase64(trimmed)) {
        const mimeType = explicitMimeType || sniffBase64(trimmed) || "image/jpeg";
        return {
          mimeType,
          base64Data: trimmed,
          dataUrl: `data:${mimeType};base64,${trimmed}`,
        };
      }
      throw new ValidationError(
        `Failed to normalize media input: not a valid file path, data URL, http URL, or base64 string: ${input.slice(0, 80)}`
      );
    }
  }

  throw new ValidationError(`Unsupported media input type: ${typeof input}`);
}
