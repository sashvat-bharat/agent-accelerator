import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  Agent,
  ConfigError,
  ModelProvider,
  clearCustomModels,
  ensureCustomProvider,
  getConcurrencyStatus,
  listModels,
  registerModel,
  resolveModel,
  setConfigs,
  setHome,
  setModel,
  setModels,
} from "../src/index.ts";
import { chosenModel, resetModels } from "../src/config/models.ts";
import { getSetting } from "../src/config/settings.ts";
import { invalidateUserFile } from "../src/config/user-file.ts";
import { withProviderSlot } from "../src/agent/governor.ts";
import { chatReply, recordingFetch } from "./helpers.ts";

// Provider names are written many ways (`OpenAI`, `gemini`, ` groq `); every place that keys or routes by provider reads them the one way.

let home = "";
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "provider-names-"));
  setHome(home);
});
afterEach(() => {
  resetModels();
  clearCustomModels();
  setHome(undefined);
  fs.rmSync(home, { recursive: true, force: true });
});

const list = (defaults: { model: string; sub_agent_model: string }, providers: Record<string, unknown>) => ({
  default: defaults,
  providers,
});

// Runs `fn` and returns the message of the ConfigError it throws.
function configProblem(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as Error).message;
  }
  throw new Error("expected a ConfigError");
}

describe("the model list", () => {
  test("a default written with gemini/ or another case is the listed google model", () => {
    setModels(list({ model: "gemini/gemini-4-argon", sub_agent_model: "Google/gemini-4-argon" }, { google: { models: ["gemini-4-argon"] } }));
    expect(listModels()?.default).toEqual({ model: "google/gemini-4-argon", sub_agent_model: "google/gemini-4-argon" });
  });

  test("two keys for one provider, and an id that repeats the provider under another name, are refused", () => {
    const twice = configProblem(() =>
      setModels(list({ model: "google/a", sub_agent_model: "google/a" }, { google: { models: ["a"] }, Gemini: { models: ["b"] } }))
    );
    expect(twice).toContain('providers.Gemini: the same provider as "google"');
    const prefixed = configProblem(() =>
      setModels(list({ model: "google/a", sub_agent_model: "google/a" }, { google: { models: ["a", "gemini/b"] } }))
    );
    expect(prefixed).toContain('"gemini/b" starts with "google/"');
    // An OpenRouter id may start with another provider's name: that is its own scope.
    setModels(list({ model: "openrouter/google/gemma-4", sub_agent_model: "openrouter/google/gemma-4" }, { openrouter: { models: ["google/gemma-4"] } }));
    expect(listModels()?.models[0]?.model).toBe("openrouter/google/gemma-4");
  });

  test("setModel saves the listed form, and a hand-written prefix in the file is read the same way", () => {
    setModels(list({ model: "google/a", sub_agent_model: "google/a" }, { google: { models: ["a", "b"] } }));
    setModel("Gemini/b");
    expect(JSON.parse(fs.readFileSync(path.join(home, "configs.json"), "utf8")).model).toBe("google/b");
    fs.writeFileSync(path.join(home, "configs.json"), JSON.stringify({ version: 1, model: "GEMINI/b" }));
    invalidateUserFile();
    expect(chosenModel()).toBe("google/b"); // not ignored as "left the list"
  });
});

describe("settings keyed by provider", () => {
  test("concurrency.per_provider keys are read as provider names, so the limit applies", async () => {
    setConfigs({ values: { catalog_refresh: "off", concurrency: { per_provider: { OpenAI: 1, gemini: 2 } } } });
    expect(getSetting("concurrency")).toEqual({ per_provider: { openai: 1, google: 2 } });
    let release = () => {};
    const first = withProviderSlot("openai", undefined, () => new Promise<void>((r) => (release = r)));
    const second = withProviderSlot("openai", undefined, async () => "second");
    await Bun.sleep(5);
    expect(getConcurrencyStatus().waiting).toBe(1); // `OpenAI: 1` holds the second openai call
    release();
    await first;
    expect(await second).toBe("second");
  });

  test("two keys for one provider are a problem in per_provider and in base_urls", () => {
    expect(configProblem(() => setConfigs({ values: { concurrency: { per_provider: { openai: 2, OpenAI: 3 } } } }))).toContain(
      'concurrency.per_provider names the provider "openai" twice ("openai" and "OpenAI")'
    );
    expect(
      configProblem(() => setConfigs({ values: { base_urls: { google: "https://a.example/v1", gemini: "https://b.example/v1" } } }))
    ).toContain('base_urls names the provider "google" twice');
    expect(configProblem(() => setConfigs({ values: { concurrency: { per_provider: { " ": 1 } } } }))).toContain("empty provider name");
  });

  test("base_urls keys are read as provider names", () => {
    setConfigs({ values: { catalog_refresh: "off", base_urls: { "  ACME-Names ": "https://acme.example/v1" } } });
    expect(getSetting("base_urls")).toEqual({ "acme-names": "https://acme.example/v1" });
  });
});

describe("routing", () => {
  test("a provider prefix in any case routes to its adapter", () => {
    expect(resolveModel("Gemini/gemini-4-argon").provider.id).toBe("google");
    expect(resolveModel("OpenAI/gpt-6").provider.id).toBe("openai");
    const scoped = resolveModel("acme-scope/model:free");
    expect([scoped.provider.id, scoped.modelId]).toEqual(["openrouter", "acme-scope/model:free"]);
  });

  test("ModelProvider helpers never put the provider in front twice", () => {
    expect(ModelProvider.GoogleGenAI("gemini/gemini-4-argon").model).toBe("google/gemini-4-argon");
    expect(ModelProvider.GoogleGenAI("Google/gemini-4-argon").model).toBe("google/gemini-4-argon");
    expect(ModelProvider.GoogleGenAI("gemini-4-argon").model).toBe("google/gemini-4-argon");
    expect(ModelProvider.OpenAI("OpenAI/gpt-6").model).toBe("openai/gpt-6");
    expect(ModelProvider.Anthropic("anthropic/claude-opus-5-5").model).toBe("anthropic/claude-opus-5-5");
    expect(ModelProvider.OpenRouter("openai/gpt-6").model).toBe("openrouter/openai/gpt-6"); // a scope, not the provider
    expect(resolveModel(ModelProvider.GoogleGenAI("gemini/gemini-4-argon").model).modelId).toBe("gemini-4-argon");
  });

  test("ensureCustomProvider keeps its apiKey and sends it", async () => {
    ensureCustomProvider("acme-key", { baseUrl: "https://acme-key.example/v1", apiKey: "k-acme" });
    const net = recordingFetch(() => chatReply("hi"));
    const agent = new Agent({ model: "acme-key/m", fetch: net.fn, runRetries: 0, maxTurns: 1 });
    expect((await agent.run("hello")).text).toBe("hi");
    expect(net.calls[0]?.url).toBe("https://acme-key.example/v1/chat/completions");
    expect(net.calls[0]?.headers["authorization"]).toBe("Bearer k-acme");
  });

  test("a provider never changes once created: other options throw, the same ones return it", () => {
    const created = resolveModel("acme-late/m").provider; // created on first use, without options
    const late = configProblem(() => ensureCustomProvider("acme-late", { baseUrl: "https://late.example/v1" }));
    expect(late).toContain('Provider "acme-late" already exists with another baseUrl');
    const keyed = ensureCustomProvider("acme-same", { baseUrl: "https://same.example/v1", apiKey: "secret-1" });
    expect(ensureCustomProvider("ACME-same", { baseUrl: "https://same.example/v1", apiKey: "secret-1" })).toBe(keyed);
    expect(ensureCustomProvider("acme-same")).toBe(keyed);
    const otherKey = configProblem(() => ensureCustomProvider("acme-same", { apiKey: "secret-2" }));
    expect(otherKey).toContain("another apiKey");
    expect(otherKey).not.toContain("secret");
    expect(ensureCustomProvider("acme-late")).toBe(created);
  });

  test("a missing base URL names the OpenRouter model when the prefix is really an OpenRouter scope", async () => {
    registerModel({ id: "acme-org/model-a", provider: "openrouter", name: "Model A", contextWindow: 1000, maxOutputTokens: 100, capabilities: {} });
    const fail = async (model: string) => {
      const agent = new Agent({ model, apiKey: "k", runRetries: 0, maxTurns: 1, fetch: recordingFetch(() => chatReply()).fn });
      try {
        await agent.run("hello");
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        return (err as Error).message;
      }
      throw new Error("expected a ConfigError");
    };
    expect(await fail("acme-org/model-a")).toContain('write "openrouter/acme-org/model-a"');
    expect(await fail("acme-org/model-b")).not.toContain("openrouter/");
  });
});

describe("a tagged model of the caller's own server is never sent to OpenRouter", () => {
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = "sk-or-from-env";
    setConfigs({ values: { catalog_refresh: "off" } });
  });
  afterEach(() => {
    if (openRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = openRouterKey;
  });

  // Runs one call and returns where it went and with which Authorization header.
  const sent = async (config: ConstructorParameters<typeof Agent>[0]) => {
    const net = recordingFetch(() => chatReply("hi"));
    const agent = new Agent({ ...config, fetch: net.fn, runRetries: 0, maxTurns: 1 });
    await agent.run("hello").catch(() => {}); // only where the request went matters here
    await agent.close();
    return { url: net.calls[0]?.url, auth: net.calls[0]?.headers["authorization"] };
  };

  test("with the agent's own baseUrl, for a local runtime or any other prefix", async () => {
    for (const prefix of ["ollama", "acme-own"]) {
      const call = await sent({ model: `${prefix}/qwen2.5:7b`, baseUrl: `http://localhost:11434/${prefix}` });
      expect(call.url).toBe(`http://localhost:11434/${prefix}/chat/completions`);
      expect(call.auth).toBeUndefined();
    }
  });

  test("the ModelProvider helper for an OpenAI-compatible server", async () => {
    const model = ModelProvider.OpenAICompatible("qwen2.5:7b", undefined, { baseUrl: "http://localhost:1234/v1" });
    expect((await sent({ model })).url).toBe("http://localhost:1234/v1/chat/completions");
  });

  test("a local runtime with no address is a setup error, not an OpenRouter call", () => {
    for (const model of ["ollama/qwen2.5:7b", "lmstudio/qwen:7b", "custom/qwen:7b"]) {
      expect(resolveModel(model).provider.id).not.toBe("openrouter");
    }
  });

  test("an API key alone reaches OpenRouter only for a model OpenRouter lists", async () => {
    registerModel({ id: "acme-org/listed:free", provider: "openrouter", name: "L", contextWindow: 1000, maxOutputTokens: 100, capabilities: {} });
    const net = recordingFetch(() => chatReply("hi"));
    const other = new Agent({ model: "acme-other/model:free", apiKey: "their-key", fetch: net.fn, runRetries: 0 });
    await expect(other.run("hello")).rejects.toBeInstanceOf(ConfigError);
    expect(net.calls).toHaveLength(0);
    const listed = await sent({ model: "acme-org/listed:free", apiKey: "sk-or-in-code" });
    expect(listed.url).toStartWith("https://openrouter.ai/");
    expect(listed.auth).toBe("Bearer sk-or-in-code");
  });

  test("a sub-agent on the same server keeps the parent's address", async () => {
    const net = recordingFetch(() => chatReply("hi"));
    const agent = new Agent({
      model: "acme-team/lead:1",
      baseUrl: "http://localhost:9000/v1",
      fetch: net.fn,
      dynamicSubagents: { model: "acme-team/worker:2" },
    });
    await agent.workers.spawn({ name: "w", instructions: "w", task: "t" });
    await agent.workers.waitAll();
    expect(net.calls[0]?.url).toBe("http://localhost:9000/v1/chat/completions");
    await agent.close();
  });
});

