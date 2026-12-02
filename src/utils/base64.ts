/** Runtime-agnostic base64 helpers — no Node Buffer, safe in browsers. */

/** Decodes base64 (whitespace ignored) to bytes, with Buffer when present, else atob; in: media and session code, out: a Uint8Array. */
export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s/g, "");
  const nodeBuffer = (globalThis as { Buffer?: typeof Buffer }).Buffer;
  if (nodeBuffer && typeof nodeBuffer.from === "function") {
    const buf = nodeBuffer.from(clean, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * True when a media string is embedded base64 rather than a file path: over 100 characters, no backslash (a Windows
 * path), only base64 characters and line breaks in its first 500, and a length that is a multiple of 4 once the line
 * breaks are gone (MIME-wrapped base64 breaks its lines every 76 characters). The ONE test the media reader, the local
 * path check and the session store share, so they always agree; in: those three, out: a boolean.
 */
export function looksLikeBase64(value: string): boolean {
  if (value.length <= 100 || value.includes("\\")) return false;
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(value.slice(0, 500))) return false;
  return value.replace(/[\r\n]/g, "").length % 4 === 0;
}

/** Encodes bytes as base64, with Buffer when present, else btoa in chunks; in: media and session code, out: a string. */
export function bytesToBase64(bytes: Uint8Array): string {
  const nodeBuffer = (globalThis as { Buffer?: typeof Buffer }).Buffer;
  if (nodeBuffer && typeof nodeBuffer.from === "function") {
    return nodeBuffer.from(bytes).toString("base64");
  }
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}
