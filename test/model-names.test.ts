import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { Agent, ConfigError, ensureCustomProvider, getProvider, resolveModel, setHome } from "../src/index.ts";

// The provider part of a model name is read once: what follows it reaches the provider as written, and a name with a
// part missing is refused.

let home = "";
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "aa-names-"));
  setHome(home);
});
afterEach(() => {
  setHome(undefined);
  fs.rmSync(home, { recursive: true, force: true });
});

// The model named in the one request a call makes; the reply does not matter here.
async function sent(model: string, how: "run" | "stream"): Promise<unknown> {
  let named: unknown;
  const agent = new Agent({
    model,
    apiKey: "k",
    ...(model.startsWith("groq/") ? { baseUrl: "https://example.test/v1" } : {}),
    runRetries: 0,
    retry: { maxRetries: 0 },
    fetch: (async (_url: string, init: RequestInit) => {
      named = JSON.parse(String(init.body)).model;
      return new Response('{"error":{"message":"no"}}', { status: 400 });
    }) as unknown as typeof fetch,
  });
  await (how === "run" ? agent.run("hi") : agent.stream("hi").result()).catch(() => {});
  await agent.close();
  return named;
}

describe("a model name that starts with its provider's name", () => {
  const cases: Array<[string, string]> = [
    ["openrouter/openrouter/free", "openrouter/free"],
    ["openrouter/openrouter/auto", "openrouter/auto"],
    ["groq/groq/compound", "groq/compound"],
    // and the ordinary names, which keep working
    ["openrouter/openai/gpt-oss-120b", "openai/gpt-oss-120b"],
    ["groq/llama-3.3-70b-versatile", "llama-3.3-70b-versatile"],
    ["openai/gpt-5.5", "gpt-5.5"],
    ["anthropic/claude-sonnet-5-5", "claude-sonnet-5-5"],
    ["google/gemini-3.5-flash-lite", "gemini-3.5-flash-lite"],
    ["google/models/gemini-3.5-flash-lite", "gemini-3.5-flash-lite"],
  ];
  for (const [model, wire] of cases)
    it(`sends "${wire}" for ${model}`, async () => {
      expect(await sent(model, "run")).toBe(wire);
      expect(await sent(model, "stream")).toBe(wire);
    });

  it("an adapter called directly still takes a name with the provider in front", async () => {
    let named: unknown;
    const fetch = (async (_url: string, init: RequestInit) => {
      named = JSON.parse(String(init.body)).model;
      return new Response("{}", { status: 400 });
    }) as unknown as typeof globalThis.fetch;
    const groq = ensureCustomProvider("names-direct", { baseUrl: "https://example.test/v1", apiKey: "k" });
    await groq.generate("names-direct/llama", { messages: [{ role: "user", content: "hi" }] }, { fetch, maxRetries: 0 }).catch(() => {});
    expect(named).toBe("llama");
    expect(getProvider("names-direct")).toBe(groq);
  });
});

describe("a model name with a part missing", () => {
  it("is refused with a ConfigError", () => {
    for (const name of ["groq/", "openai/", "gemini/", "/llama"]) expect(() => resolveModel(name)).toThrow(ConfigError);
  });

  it("an empty prefix or one with a slash is not registered", () => {
    for (const prefix of ["", "   ", "a/b", "groq/"]) expect(() => ensureCustomProvider(prefix)).toThrow(ConfigError);
    expect(() => getProvider("")).toThrow(ConfigError);
  });
});
