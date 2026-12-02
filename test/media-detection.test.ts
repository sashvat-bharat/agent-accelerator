import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { normalizeMediaInput, sniffMimeType } from "../src/utils/media.ts";
import { isLocalPathInput } from "../src/utils/safe-io.ts";
import { bytesToBase64 } from "../src/utils/base64.ts";
import { embeddedMedia } from "../src/session/store.ts";
import { readInputPart } from "../src/utils/provider-call.ts";
import { mp4DurationSeconds } from "../src/utils/mp4.ts";
import { ValidationError } from "../src/types/errors.ts";
import { PNG, fakeMp4 } from "./video-fixtures.ts";

// How the SDK tells what a media input is: photo formats that share MP4's header, base64 with line breaks, clips of
// unknown length, and local files it must not read whole.

const dirs: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "media-detect-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// An ISO media header (`ftyp` box) with a major brand and compatible brands, followed by some bytes.
function ftyp(major: string, ...compatible: string[]): Uint8Array {
  const brands = [major, "\0\0\0\0", ...compatible].join(""); // the minor version sits between the two
  const size = 8 + brands.length;
  const head = [(size >>> 24) & 255, (size >>> 16) & 255, (size >>> 8) & 255, size & 255, ...[..."ftyp", ...brands].map((c) => c.charCodeAt(0))];
  return Uint8Array.from([...head, ...new Array(32).fill(1)]);
}

// Base64 of `bytes`, wrapped every 76 characters with CRLF the way MIME writes it.
const wrapped = (bytes: Uint8Array): string => bytesToBase64(bytes).replace(/.{76}/g, "$&\r\n");

describe("photo formats that share the MP4 header", () => {
  test("HEIC, HEIF and AVIF bytes are images, and MP4, MOV and M4A keep their types", () => {
    expect(sniffMimeType(ftyp("heic", "mif1", "heic"))).toBe("image/heic");
    expect(sniffMimeType(ftyp("heix", "mif1"))).toBe("image/heic");
    expect(sniffMimeType(ftyp("avif", "mif1", "miaf"))).toBe("image/avif");
    expect(sniffMimeType(ftyp("mif1", "miaf", "avif"))).toBe("image/avif");
    expect(sniffMimeType(ftyp("mif1", "heic"))).toBe("image/heif");
    expect(sniffMimeType(ftyp("isom", "isom", "mp41"))).toBe("video/mp4");
    expect(sniffMimeType(ftyp("qt  "))).toBe("video/quicktime");
    expect(sniffMimeType(ftyp("M4A ", "isom"))).toBe("audio/m4a");
  });

  test("bytes and file names say image, so a photo is never sent as a video", async () => {
    expect((await normalizeMediaInput(ftyp("heic", "mif1"))).mimeType).toBe("image/heic");
    const dir = tmp();
    for (const [name, type] of [["a.heic", "image/heic"], ["b.HEIF", "image/heif"], ["c.avif", "image/avif"]]) {
      fs.writeFileSync(path.join(dir, name!), new Uint8Array(40).fill(3)); // no known header: the name decides
      expect((await normalizeMediaInput(path.join(dir, name!))).mimeType).toBe(type!);
    }
  });
});

describe("base64 with line breaks", () => {
  const bytes = Uint8Array.from([...PNG, ...new Array(164).fill(9)]); // 180 bytes: 240 base64 characters, 3 line breaks
  const text = wrapped(bytes);

  test("the fixture really is wrapped base64 whose raw length is not a multiple of 4", () => {
    expect(text).toContain("\r\n");
    expect(text.length % 4).not.toBe(0);
  });

  test("is read as the image it holds, never as a file path", async () => {
    expect(isLocalPathInput(text)).toBe(false);
    const media = await normalizeMediaInput(text);
    expect(media.mimeType).toBe("image/png");
    expect(media.base64Data).toBe(bytesToBase64(bytes));
  });

  test("passes the fileAccess check, which applies to local paths only", async () => {
    const part = await readInputPart({ type: "image", image: text }, { roots: [tmp()] });
    expect(part).toMatchObject({ kind: "image", media: { mimeType: "image/png" } });
  });

  test("is saved as a media file by the session store, not kept inline", () => {
    const found = embeddedMedia({ type: "image", image: text } as never);
    expect(found?.bytes).toEqual(bytes);
  });
});

describe("clip length", () => {
  test("an MP4 that says its length is unknown (all bits set) has no length, in both header versions", () => {
    expect(mp4DurationSeconds(fakeMp4(0xffffffff / 1000))).toBeUndefined(); // version 0: 32 bits
    const v1 = fakeMp4(1, { version: 1 });
    v1.fill(0xff, 60, 68); // version 1: the 64-bit duration after the 20-byte box headers and 24 bytes of the mvhd body
    expect(mp4DurationSeconds(v1)).toBeUndefined();
    expect(mp4DurationSeconds(fakeMp4(12.5))).toBe(12.5);
    expect(mp4DurationSeconds(fakeMp4(3, { version: 1 }))).toBe(3);
  });
});

describe("local files the SDK reads itself", () => {
  test("a file over 200 MB is refused before it is read", async () => {
    const file = path.join(tmp(), "huge.mp4");
    fs.writeFileSync(file, "");
    fs.truncateSync(file, 200_000_001); // sparse: takes no disk space
    const err = await normalizeMediaInput(file).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toContain("over the 200 MB");
  });

  test("a folder is refused as not a regular file", async () => {
    const err = await normalizeMediaInput(tmp()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toContain("not a regular file");
  });
});
