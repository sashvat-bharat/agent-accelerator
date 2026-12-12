// The version the SDK reports in its User-Agent header is the one in its own package.json, however the app that uses it
// was started (`bun run` and `npm run` set npm_package_version to the version of the APP, not of the SDK).
import { describe, it, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import pkg from "../package.json";
import { refreshModelCatalog } from "../src/models/catalog-cache.ts";
import { setHome } from "../src/utils/home.ts";
import { buildSessionHeaders, sdkVersion } from "../src/utils/headers.ts";

describe("the SDK version", () => {
  it("is a plain x.y.z version", () => {
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(sdkVersion()).toBe(pkg.version);
  });

  it("goes into the User-Agent from package.json, not from the host app's npm_package_version", () => {
    const before = process.env["npm_package_version"];
    process.env["npm_package_version"] = "7.7.7";
    try {
      expect(buildSessionHeaders("google")["User-Agent"]).toBe(`Agent-Accelerator/${pkg.version}`);
    } finally {
      if (before === undefined) delete process.env["npm_package_version"];
      else process.env["npm_package_version"] = before;
    }
  });

  it("uses package.json version in the catalog-cache User-Agent header too", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-ver-"));
    const prevFetch = globalThis.fetch;
    let seenUserAgent: string | undefined;
    setHome(tmp);
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenUserAgent = headers.get("user-agent") ?? undefined;
      return new Response(JSON.stringify({ google: { models: {} }, openai: { models: {} }, anthropic: { models: {} }, openrouter: { models: {} } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      await refreshModelCatalog({ force: true });
      expect(seenUserAgent).toBe(`agent-accelerator/${pkg.version}`);
    } finally {
      globalThis.fetch = prevFetch;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
