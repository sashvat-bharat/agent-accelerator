import { describe, it, expect } from "bun:test";
import { buildSessionHeaders } from "../src/utils/headers.ts";
import { setAttribution, getAttribution } from "../src/utils/headers.ts";
import pkg from "../package.json";

describe("Caching & Session Affinity", () => {
  it("should generate proper session headers for OpenRouter (x-session-id)", () => {
    const sessionId = "session_or_999";
    const headers = buildSessionHeaders("openrouter", undefined, sessionId);
    expect(headers["x-session-id"]).toBe(sessionId);
  });

  it("sends NO OpenRouter attribution by default, only what setAttribution() configured", () => {
    const before = getAttribution();
    try {
      setAttribution({});
      const none = buildSessionHeaders("openrouter", undefined, "s1");
      expect(none["HTTP-Referer"]).toBeUndefined();
      expect(none["X-Title"]).toBeUndefined();
      const noSession = buildSessionHeaders("openrouter");
      expect(noSession["HTTP-Referer"]).toBeUndefined();
      setAttribution({ referer: "https://my.app", title: "My App" });
      const opted = buildSessionHeaders("openrouter", undefined, "s1");
      expect(opted["HTTP-Referer"]).toBe("https://my.app");
      expect(opted["X-Title"]).toBe("My App");
    } finally {
      setAttribution({});
      setAttribution(before);
    }
  });

  it("should generate proper headers for Google (x-goog-api-client & session headers)", () => {
    const sessionId = "session_goog_777";
    const headers = buildSessionHeaders("google", undefined, sessionId);
    expect(headers["x-goog-api-client"]).toBe(`agent-accelerator/${pkg.version}`);
    expect(headers["x-session-id"]).toBe(sessionId);
    expect(headers["x-client-request-id"]).toBe(sessionId);
  });

  it("leaves a worker Agent's cache unset (provider default) and validates the cache value", async () => {
    const { Agent, ConfigError } = await import("../src/index.ts");
    const sub = new Agent({ name: "analyst", instructions: "Analyze data", model: "google/gemini-3.5-flash-lite" });
    expect(sub.cache).toBeUndefined();
    expect(new Agent({ model: "google/gemini-3.5-flash-lite", cache: "5m" }).cache).toBe("5m");
    // The pre-0.5.1 object form is a hard break with a fix-it message.
    expect(() => new Agent({ model: "google/gemini-3.5-flash-lite", cache: { retention: "short" } as any })).toThrow(ConfigError);
  });

  it("should send session affinity headers on native custom requests", async () => {
    const { OpenAICompatibleChatProvider } = await import("../src/providers/openai-compat.ts");
    const provider = new OpenAICompatibleChatProvider("groq", {
      baseUrl: "https://api.groq.com/openai/v1",
    });
    const originalFetch = globalThis.fetch;
    let sentHeaders: any = null;
    let sentBody: any = null;
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      sentHeaders = req.headers;
      sentBody = JSON.parse(req.body);
      return new Response(
        JSON.stringify({
          id: "c",
          choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200 }
      );
    };
    try {
      await provider.generate(
        "llama-3.3-70b-versatile",
        { messages: [{ role: "user", content: "hi" }] },
        { apiKey: "k", sessionId: "test-sess-456" }
      );
      // Headers-only affinity (strict endpoints reject unknown body properties).
      expect(sentHeaders["x-session-id"]).toBe("test-sess-456");
      expect(sentBody.session_id).toBeUndefined();
      expect(sentBody.prompt_cache_key).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
