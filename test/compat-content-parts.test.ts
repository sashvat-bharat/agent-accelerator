import { describe, expect, it } from "bun:test";
import { OpenAICompatibleChatProvider } from "../src/providers/openai-compat.ts";

// Chat Completions array content: Mistral-style thinking and text parts work in both whole and streamed replies.

const provider = new OpenAICompatibleChatProvider("mistral");
const context = { messages: [{ role: "user" as const, content: "hi" }] };
const options = { apiKey: "k", baseUrl: "http://localhost:1/v1", maxRetries: 0 };
const chunk = (delta: object, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const answering = (body: string, type: string) =>
  (async () => new Response(body, { status: 200, headers: { "content-type": type } })) as unknown as typeof fetch;

describe("OpenAI-compatible: array content parts", () => {
  it("reads thinking and text parts in a whole reply", async () => {
    const body = JSON.stringify({
      id: "1",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: [{ type: "text", text: "first step" }] },
              { type: "thinking", text: "second step" },
              { type: "thinking", thinking: "third step" },
              { type: "text", text: "Hello " },
              { type: "unknown", data: 123 },
              null,
              { type: "text", text: "world" },
            ],
          },
          finish_reason: "stop",
        },
      ],
    });
    const res = await provider.generate("m", context, { ...options, fetch: answering(body, "application/json") });
    expect(res.text).toBe("Hello world");
    expect(res.thinking).toBe("first step\nsecond step\nthird step");
    expect(res.finishReason).toBe("stop");
  });

  it("falls back to refusal when array content has no text parts", async () => {
    const body = JSON.stringify({
      id: "1",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: [{ type: "thinking", text: "hmm" }],
            refusal: "Cannot answer.",
          },
          finish_reason: "stop",
        },
      ],
    });
    const res = await provider.generate("m", context, { ...options, fetch: answering(body, "application/json") });
    expect(res.text).toBe("Cannot answer.");
    expect(res.thinking).toBe("hmm");
    expect(res.finishReason).toBe("refusal");
  });

  it("does not duplicate thinking when reasoning_content is also sent", async () => {
    const body = JSON.stringify({
      id: "1",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            reasoning_content: "from field",
            content: [
              { type: "thinking", text: "from part" },
              { type: "text", text: "answer" },
            ],
          },
          finish_reason: "stop",
        },
      ],
    });
    const res = await provider.generate("m", context, { ...options, fetch: answering(body, "application/json") });
    expect(res.text).toBe("answer");
    expect(res.thinking).toBe("from field");
  });

  it("streams thinking and text parts as deltas", async () => {
    const sse =
      chunk({ content: [{ type: "thinking", thinking: [{ type: "text", text: "plan " }] }] }) +
      chunk({
        content: [
          { type: "thinking", text: "done" },
          { type: "text", text: "Hi " },
          { type: "unknown" },
          { type: "text", text: "there" },
        ],
      }) +
      chunk({}, "stop") +
      "data: [DONE]\n\n";
    const stream = provider.stream("m", context, { ...options, fetch: answering(sse, "text/event-stream") });
    const textDeltas: string[] = [];
    const thinkingDeltas: string[] = [];
    for await (const ev of stream) {
      if (ev.type === "text_delta" && ev.delta) textDeltas.push(ev.delta);
      if (ev.type === "thinking_delta" && ev.thinkingDelta) thinkingDeltas.push(ev.thinkingDelta);
    }
    const res = await stream.result();
    expect(textDeltas).toEqual(["Hi there"]);
    expect(thinkingDeltas).toEqual(["plan ", "done"]);
    expect(res.text).toBe("Hi there");
    expect(res.thinking).toBe("plan done");
  });

  it("does not duplicate streamed thinking when reasoning_content is also sent", async () => {
    const sse =
      chunk({
        reasoning_content: "from field",
        content: [
          { type: "thinking", text: "from part" },
          { type: "text", text: "ok" },
        ],
      }) +
      chunk({}, "stop") +
      "data: [DONE]\n\n";
    const res = await provider
      .stream("m", context, { ...options, fetch: answering(sse, "text/event-stream") })
      .result();
    expect(res.text).toBe("ok");
    expect(res.thinking).toBe("from field");
  });
});
