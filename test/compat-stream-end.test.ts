import { describe, expect, it } from "bun:test";
import { OpenAICompatibleChatProvider } from "../src/providers/openai-compat.ts";
import { OpenRouterChatCompletionsProvider } from "../src/providers/openrouter.ts";

// Chat Completions replies: an error sent as plain text is an error, and a stream with no end event is not a finished answer.

const chunk = (delta: object, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const failed = `data: ${JSON.stringify({ error: "out of memory" })}\n\n`;
const context = { messages: [{ role: "user" as const, content: "hi" }] };
const answering = (body: string, type: string) =>
  (async () => new Response(body, { status: 200, headers: { "content-type": type } })) as unknown as typeof fetch;

for (const [name, provider, model, options] of [
  ["OpenAI-compatible", new OpenAICompatibleChatProvider("acme"), "m", { apiKey: "k", baseUrl: "http://localhost:1/v1", maxRetries: 0 }],
  ["OpenRouter", new OpenRouterChatCompletionsProvider(), "openai/gpt-5.5", { apiKey: "k", maxRetries: 0 }],
] as const) {
  const streamed = (body: string) =>
    provider.stream(model, context, { ...options, fetch: answering(body, "text/event-stream") }).result();

  describe(`${name}: the end of a reply`, () => {
    it("fails on an error sent as text, in a stream", async () => {
      await expect(streamed(chunk({ content: "half" }) + failed + "data: [DONE]\n\n")).rejects.toThrow("out of memory");
    });

    it("fails on an error sent as text, in a whole reply", async () => {
      const fetch = answering(JSON.stringify({ error: "out of memory" }), "application/json");
      await expect(provider.generate(model, context, { ...options, fetch })).rejects.toThrow("out of memory");
    });

    it("fails a stream that stops with half an answer and no end event", async () => {
      const error = await streamed(chunk({ content: "half" })).catch((e) => e);
      expect([error.code, error.retryable]).toEqual(["incomplete_stream", true]);
    });

    it("takes a finish reason or [DONE] as the end", async () => {
      expect((await streamed(chunk({ content: "all" }, "stop"))).text).toBe("all");
      expect((await streamed(chunk({ content: "all" }) + "data: [DONE]\n\n")).text).toBe("all");
    });
  });
}
