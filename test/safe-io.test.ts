import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  assertPathAllowed,
  enforceFileAccess,
  fetchRemoteBytes,
  isPrivateAddress,
  isLocalPathInput,
  RemoteFetchError,
  setHostLookup,
} from "../src/utils/safe-io.ts";
import { normalizeMediaInput } from "../src/utils/media.ts";
import { SecurityPolicyError, ValidationError } from "../src/types/errors.ts";
import { Agent } from "../src/index.ts";

const ORIGINAL_FETCH = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

describe("private address detection", () => {
  it("flags loopback, LAN, link-local, CGNAT and unique-local ranges", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "[::1]"]) {
      expect(isPrivateAddress(a)).toBe(true);
    }
    for (const a of ["8.8.8.8", "172.32.0.1", "1.1.1.1", "2606:4700::1111"]) {
      expect(isPrivateAddress(a)).toBe(false);
    }
  });

  it("sees an IPv4 address hidden in an IPv6 one, in any written form", () => {
    for (const a of [
      "::ffff:7f00:1", // what new URL() writes for [::ffff:127.0.0.1]
      "::ffff:a9fe:a9fe", // 169.254.169.254
      "::ffff:0a00:0001",
      "0:0:0:0:0:ffff:7f00:1",
      "::127.0.0.1", // IPv4-compatible, dotted
      "::7f00:1", // IPv4-compatible, hex
      "::a9fe:a9fe",
      "64:ff9b::7f00:1", // NAT64 of 127.0.0.1
      "64:ff9b::10.0.0.1",
      "fec0::1", // site-local
      "FE80::1%eth0", // zone id, upper case
      "fc00::1",
      "[::ffff:c0a8:101]", // 192.168.1.1 in brackets
      "::ffff:0:7f00:1", // IPv4-translated 127.0.0.1
      "::ffff:0:127.0.0.1",
      "0:0:0:0:ffff:0:a9fe:a9fe", // IPv4-translated 169.254.169.254
    ]) {
      expect(isPrivateAddress(a)).toBe(true);
    }
    for (const a of ["::ffff:808:808", "::808:808", "64:ff9b::808:808", "2001:4860:4860::8888", "::ffff:8.8.8.8", "::ffff:0:808:808"]) {
      expect(isPrivateAddress(a)).toBe(false);
    }
  });

  it("refuses an IPv6 address it cannot read", () => {
    for (const a of ["1:2:3:4:5:6:7:8:9", "::1::2", "gggg::1", "1:2:3", "::ffff:300.1.1.1"]) {
      expect(isPrivateAddress(a)).toBe(true);
    }
  });

  it("blocks multicast, reserved, broadcast, 192.0.0.0/24, 198.18.0.0/15, 6to4 private and local NAT64", () => {
    for (const a of [
      "192.0.0.1",
      "198.18.0.1",
      "198.19.255.254",
      "224.0.0.1",
      "239.255.255.255",
      "240.0.0.1",
      "255.255.255.255",
      "ff02::1",
      "2002:7f00:1::",
      "2002:c0a8:101::",
      "2002:c000:0001::",
      "64:ff9b:1::1",
      "::ffff:224.0.0.1",
    ]) {
      expect(isPrivateAddress(a), a).toBe(true);
    }
    for (const a of ["192.0.1.1", "198.20.0.1", "2002:0808:0808::"]) {
      expect(isPrivateAddress(a), a).toBe(false);
    }
  });
});

describe("local path containment", () => {
  it("allows files inside roots, rejects siblings, traversal, symlink escapes and URL schemes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "accel-root-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "accel-outside-"));
    fs.writeFileSync(path.join(root, "ok.txt"), "x");
    fs.writeFileSync(path.join(outside, "no.txt"), "x");
    fs.symlinkSync(outside, path.join(root, "link"));
    await assertPathAllowed(path.join(root, "ok.txt"), [root]);
    await expect(assertPathAllowed(path.join(outside, "no.txt"), [root])).rejects.toThrow(/outside the allowed/);
    await expect(assertPathAllowed(path.join(root, "..", path.basename(outside), "no.txt"), [root])).rejects.toThrow();
    await expect(assertPathAllowed(path.join(root, "link", "no.txt"), [root])).rejects.toThrow(/outside the allowed/);
    await expect(assertPathAllowed("file:///etc/passwd", [root])).rejects.toThrow(/URL scheme/);
    await expect(assertPathAllowed(path.join(root, "ok.txt"), [])).rejects.toThrow(/no local paths/);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it("classifies media strings like normalizeMediaInput", () => {
    expect(isLocalPathInput("/etc/passwd")).toBe(true);
    expect(isLocalPathInput("./a.png")).toBe(true);
    expect(isLocalPathInput("https://x/y.png")).toBe(false);
    expect(isLocalPathInput("data:image/png;base64,AAAA")).toBe(false);
    expect(isLocalPathInput("QUJD".repeat(40))).toBe(false);
  });

  it("enforceFileAccess scans media parts only", async () => {
    const msgs: any[] = [
      { role: "user", content: [{ type: "text", text: "/etc/passwd" }, { type: "image", image: "https://x/y.png" }] },
    ];
    await enforceFileAccess(msgs, []);
    msgs.push({ role: "user", content: [{ type: "image", image: "/etc/passwd" }] });
    await expect(enforceFileAccess(msgs, [os.tmpdir()])).rejects.toThrow(/outside the allowed/);
  });

  it("Agent with fileAccess.roots rejects out-of-root media before any network call", async () => {
    let called = false;
    (globalThis as any).fetch = async () => {
      called = true;
      return new Response("{}", { status: 200 });
    };
    const agent = new Agent({
      model: "google/gemini-3.5-flash-lite",
      apiKey: "k",
      fileAccess: { roots: [os.tmpdir()] },
    });
    await expect(
      agent.run([{ type: "text", text: "describe" }, { type: "image", image: "/etc/hostname" }] as any)
    ).rejects.toThrow(/outside the allowed fileAccess roots/);
    expect(called).toBe(false);
  });

  it("follows a link the way the file read does, so link/.. cannot reach outside the roots", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "accel-dotdot-"));
    const root = path.join(base, "root");
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(base, "outside", "deep"), { recursive: true });
    fs.writeFileSync(path.join(base, "outside", "secret.txt"), "secret");
    fs.writeFileSync(path.join(root, "secret.txt"), "decoy");
    fs.symlinkSync(path.join(base, "outside", "deep"), path.join(root, "link"));
    const trick = `${root}/link/../secret.txt`; // as text it is root/secret.txt, the read opens outside/secret.txt
    expect(fs.readFileSync(trick, "utf8")).toBe("secret");
    await expect(assertPathAllowed(trick, [root])).rejects.toThrow(SecurityPolicyError);
    await assertPathAllowed(path.join(root, "secret.txt"), [root]);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("allows a file whose name starts with two dots", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "accel-dots-"));
    fs.writeFileSync(path.join(root, "..notes.txt"), "x");
    await assertPathAllowed(path.join(root, "..notes.txt"), [root]);
    await expect(assertPathAllowed(path.join(root, ".."), [root])).rejects.toThrow(SecurityPolicyError);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("never reads a data: string as a file path, since the roots check treats it as inline data", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "accel-data-"));
    fs.mkdirSync(path.join(base, "data:"));
    fs.writeFileSync(path.join(base, "secret.txt"), "secret");
    const cwd = process.cwd();
    process.chdir(base); // "data:/../secret.txt" is now a real relative path to a file
    try {
      await expect(normalizeMediaInput("data:/../secret.txt")).rejects.toThrow(ValidationError);
    } finally {
      process.chdir(cwd);
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("fetchRemoteBytes", () => {
  it("blocks private hosts when allowPrivateNetwork is false", async () => {
    (globalThis as any).fetch = async () => {
      throw new Error("network must not be reached");
    };
    await expect(fetchRemoteBytes("http://169.254.169.254/x", { allowPrivateNetwork: false })).rejects.toBeInstanceOf(RemoteFetchError);
    await expect(fetchRemoteBytes("http://localhost:8080/x", { allowPrivateNetwork: false })).rejects.toThrow(/private\/internal host/);
    await expect(fetchRemoteBytes("ftp://example.com/x")).rejects.toThrow(/Only http/);
  });

  it("re-validates every redirect hop", async () => {
    const seen: string[] = [];
    (globalThis as any).fetch = async (url: string) => {
      seen.push(url);
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } });
    };
    await expect(fetchRemoteBytes("https://8.8.8.8/start", { allowPrivateNetwork: false })).rejects.toThrow(/private\/internal host/);
    expect(seen).toEqual(["https://8.8.8.8/start"]);
  });

  it("enforces the byte cap while streaming (declared and undeclared sizes)", async () => {
    (globalThis as any).fetch = async () => new Response(new Uint8Array(2000), { status: 200 });
    await expect(fetchRemoteBytes("https://8.8.8.8/big", { maxBytes: 1000 })).rejects.toMatchObject({ reason: "too_large" });
    (globalThis as any).fetch = async () =>
      new Response(new Uint8Array(10), { status: 200, headers: { "content-length": "999999999" } });
    await expect(fetchRemoteBytes("https://8.8.8.8/big", { maxBytes: 1000 })).rejects.toMatchObject({ reason: "too_large" });
  });

  it("returns bytes and content type for a normal response", async () => {
    (globalThis as any).fetch = async () =>
      new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } });
    const res = await fetchRemoteBytes("https://8.8.8.8/ok.png");
    expect(res.ok).toBe(true);
    expect(res.contentType).toBe("image/png");
    expect([...res.bytes]).toEqual([1, 2, 3]);
  });
});

describe("media URLs read by the SDK (normalizeMediaInput)", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

  it("refuses private, loopback, link-local and metadata hosts before any request, in any written form", async () => {
    let calls = 0;
    (globalThis as any).fetch = async () => {
      calls++;
      return new Response(PNG, { status: 200 });
    };
    for (const url of [
      "http://127.0.0.1/x.png",
      "http://localhost:3000/x.png",
      "http://2130706433/x.png", // 127.0.0.1 as one number
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/x.png",
      "http://[::ffff:127.0.0.1]/x.png", // the URL parser writes this as [::ffff:7f00:1]
      "http://[::ffff:169.254.169.254]/latest/meta-data",
      "http://[::127.0.0.1]/x.png",
      "http://[64:ff9b::7f00:1]/x.png",
      "http://metadata.google.internal/computeMetadata/v1/",
      "https://printer.local/scan.png",
      "http://[::ffff:0:127.0.0.1]/x.png", // IPv4-translated
    ]) {
      const err = await normalizeMediaInput(url).catch((e: unknown) => e);
      expect(err, url).toBeInstanceOf(RemoteFetchError);
      expect(err, url).toBeInstanceOf(SecurityPolicyError);
      expect(String((err as Error).message), url).toMatch(/Download the file yourself/);
    }
    expect(calls).toBe(0);
  });

  it("refuses a public URL that redirects to a private host", async () => {
    const seen: string[] = [];
    (globalThis as any).fetch = async (url: string) => {
      seen.push(url);
      return new Response(null, { status: 302, headers: { location: "http://10.0.0.5/secret.png" } });
    };
    await expect(normalizeMediaInput("https://8.8.8.8/start.png")).rejects.toBeInstanceOf(RemoteFetchError);
    expect(seen).toEqual(["https://8.8.8.8/start.png"]);
  });

  it("still downloads a public URL, and still takes bytes, a data URL or base64 for a private file", async () => {
    (globalThis as any).fetch = async () => new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    expect((await normalizeMediaInput("https://8.8.8.8/ok.png")).mimeType).toBe("image/png");
    const viaBytes = await normalizeMediaInput(PNG);
    expect(viaBytes.mimeType).toBe("image/png");
    expect((await normalizeMediaInput(viaBytes.dataUrl)).base64Data).toBe(viaBytes.base64Data);
  });

  it("refuses a name whose addresses cannot be looked up, before any request and on a redirect hop", async () => {
    const seen: string[] = [];
    (globalThis as any).fetch = async (url: string) => {
      seen.push(url);
      return url.includes("8.8.8.8")
        ? new Response(null, { status: 302, headers: { location: "https://nowhere.example/x.png" } })
        : new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    };
    setHostLookup(async (host) => {
      throw new Error(`getaddrinfo ENOTFOUND ${host}`);
    });
    const err = await normalizeMediaInput("https://nowhere.example/x.png").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteFetchError);
    expect(String((err as Error).message)).toMatch(/Cannot check host "nowhere\.example".*ENOTFOUND.*Download the file yourself/);
    await expect(normalizeMediaInput("https://8.8.8.8/start.png")).rejects.toThrow(/Cannot check host "nowhere\.example"/);
    expect(seen).toEqual(["https://8.8.8.8/start.png"]); // the unchecked name was never fetched
    setHostLookup(async () => []); // an empty answer cannot be checked either
    await expect(normalizeMediaInput("https://nowhere.example/x.png")).rejects.toThrow(/Cannot check host/);
    expect(seen).toHaveLength(1);
  });

  it("refuses a name when any of its addresses is private, and downloads it when all are public", async () => {
    (globalThis as any).fetch = async () => new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    setHostLookup(async () => ["203.0.113.10", "10.0.0.5"]);
    await expect(normalizeMediaInput("https://mixed.example/x.png")).rejects.toThrow(/resolves to a private\/internal address/);
    setHostLookup(async () => ["203.0.113.10", "::ffff:0:7f00:1"]);
    await expect(normalizeMediaInput("https://mixed.example/x.png")).rejects.toThrow(/resolves to a private\/internal address/);
    setHostLookup(async () => ["203.0.113.10", "2001:db8::1"]);
    expect((await normalizeMediaInput("https://public.example/x.png")).mimeType).toBe("image/png");
  });

  it("keeps the guard active on Node/Bun with DOM shims, and skips it only in a real browser runtime", async () => {
    (globalThis as any).fetch = async () => new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    const g = globalThis as { window?: unknown; process?: unknown };
    const prevProcess = g.process;
    g.window = { document: {} };
    try {
      // Server-side DOM shim (jsdom/happy-dom/SSR) still has Node/Bun versions.
      await expect(normalizeMediaInput("http://169.254.169.254/latest/meta-data")).rejects.toBeInstanceOf(
        RemoteFetchError
      );
      // Real browser runtime has no `process`.
      g.process = undefined;
      expect((await normalizeMediaInput("http://localhost:3000/x.png")).mimeType).toBe("image/png");
    } finally {
      g.process = prevProcess;
      delete g.window;
    }
    await expect(normalizeMediaInput("http://localhost:3000/x.png")).rejects.toBeInstanceOf(RemoteFetchError);
  });
});
