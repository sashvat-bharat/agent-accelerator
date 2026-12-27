import { describe, it, expect, afterEach } from "bun:test";
import { ensureCustomProvider, resolveModel, getProvider } from "../src/index.ts";
import { OpenAICompatibleChatProvider, CustomProvider, createOpenAICompatibleProvider, createCustomProvider } from "../src/providers/openai-compat.ts";
import { captureWarnings } from "./helpers.ts";

const ORIGINAL_FETCH = globalThis.fetch;

const TEXT_RESPONSE = {
  id: "chatcmpl-test123",
  object: "chat.completion",
  created: 1750000000,
  model: "llama-3.3-70b-versatile",
  choices: [{ index: 0, message: { role: "assistant", content: "Hello there" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
};

function mockJson(body: unknown, status = 200) {
  (globalThis as any).fetch = async () => {
    return new Response(JSON.stringify(body), { status });
  };
}

describe("OpenAICompatibleChatProvider (native REST, mocked)", () => {
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
  });

  it("is registered for custom prefixes with scoped model ids preserved", () => {
    const r = resolveModel("groq/llama-3.3-70b-versatile");
    expect(r.provider.id).toBe("groq");
    expect(r.modelId).toBe("llama-3.3-70b-versatile");
    expect(r.provider).toBeInstanceOf(OpenAICompatibleChatProvider);
    expect(r.provider).toBeInstanceOf(OpenAICompatibleChatProvider);
    expect(getProvider("groq")).toBe(r.provider);
  });

  it("generates text with a strict-subset body (no reasoning/tier/session extras)", async () => {
    let sentBody: any = null;
    let sentHeaders: any = null;
    let sentUrl = "";
    (globalThis as any).fetch = async (url: unknown, req: any) => {
      sentUrl = String(url);
      sentBody = JSON.parse(req.body);
      sentHeaders = req.headers;
      return new Response(JSON.stringify(TEXT_RESPONSE), { status: 200 });
    };
    const provider = new OpenAICompatibleChatProvider("groq", {
      baseUrl: "https://api.groq.com/openai/v1",
    });
    const res = await provider.generate(
      "llama-3.3-70b-versatile",
      { systemPrompt: "Be concise.", messages: [{ role: "user", content: "Hi" }] },
      { apiKey: "k", sessionId: "s-groq", thinking: { enabled: true, level: "low" }, serviceTier: "priority", cache: "12h" }
    );
    expect(res.text).toBe("Hello there");
    expect(res.responseId).toBe("chatcmpl-test123");
    expect(res.provider).toBe("groq");
    expect(res.model).toBe("llama-3.3-70b-versatile");
    expect(res.usage.inputTokens).toBe(20);
    expect(res.finishReason).toBe("stop");
    expect(sentUrl).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(sentBody.model).toBe("llama-3.3-70b-versatile");
    expect(sentBody.messages[0]).toEqual({ role: "system", content: "Be concise." });
    expect(sentBody.reasoning).toBeUndefined();
    expect(sentBody.service_tier).toBeUndefined();
    expect(sentBody.session_id).toBeUndefined();
    expect(sentBody.prompt_cache_key).toBeUndefined();
    expect(sentHeaders["Authorization"]).toBe("Bearer k");
    expect(sentHeaders["x-session-id"]).toBe("s-groq");
  });

  it("parses tool calls and tolerates reasoning fields into thinking", async () => {
    mockJson({
      id: "c-tools",
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            reasoning: "let me check",
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 },
    });
    const provider = new OpenAICompatibleChatProvider("groq", {
      baseUrl: "https://api.groq.com/openai/v1",
    });
    const res = await provider.generate(
      "m",
      { messages: [{ role: "user", content: "Weather?" }] },
      { apiKey: "k" }
    );
    expect(res.finishReason).toBe("tool_calls");
    expect(res.toolCalls?.length).toBe(1);
    expect(res.toolCalls?.[0]?.name).toBe("get_weather");
    expect(res.toolCalls?.[0]?.arguments).toEqual({ city: "Paris" });
    expect(res.thinking).toBe("let me check");
  });

  it("captures Gemini thought signatures and echoes them on the next turn", async () => {
    const SIG = "c2lnbmF0dXJl";
    const bodies: any[] = [];
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      bodies.push(JSON.parse(req.body));
      const second = bodies.length > 1;
      return new Response(
        JSON.stringify(
          second
            ? TEXT_RESPONSE
            : {
                id: "c-sig",
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "call_1",
                          type: "function",
                          function: { name: "t", arguments: "{}" },
                          extra_content: { google: { thought_signature: SIG } },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
                usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
              }
        ),
        { status: 200 }
      );
    };
    const provider = new OpenAICompatibleChatProvider("compat", {
      baseUrl: "https://compat.example/v1",
    });
    const turn1 = await provider.generate(
      "m",
      { messages: [{ role: "user", content: "hi" }] },
      { apiKey: "k" }
    );
    expect(turn1.toolCalls?.[0]?.thoughtSignature).toBe(SIG);

    await provider.generate(
      "m",
      {
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: [{ type: "tool_call", id: "call_1", name: "t", arguments: {}, thoughtSignature: SIG } as any],
          },
          { role: "tool", content: [{ type: "tool_result", id: "call_1", name: "t", result: "ok" }] } as any,
        ],
      },
      { apiKey: "k" }
    );
    const asst = bodies[1].messages.find((m: any) => m.role === "assistant");
    expect(asst.tool_calls[0].extra_content?.google?.thought_signature).toBe(SIG);
  });

  it("fails fast without a key on cloud endpoints, allows local ones keyless", async () => {
    const provider = new OpenAICompatibleChatProvider("groq", {
      baseUrl: "https://api.groq.com/openai/v1",
    });
    const err = await provider
      .generate("m", { messages: [{ role: "user", content: "hi" }] }, {})
      .then(() => null)
      .catch((e) => e);
    expect(String(err?.message ?? err)).toMatch(/Missing API key for "groq".*GROQ_API_KEY/);

    let sentHeaders: any = null;
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      sentHeaders = req.headers;
      return new Response(JSON.stringify(TEXT_RESPONSE), { status: 200 });
    };
    const local = new OpenAICompatibleChatProvider("ollama", { baseUrl: "http://localhost:11434/v1" });
    const res = await local.generate("qwen2.5-coder", { messages: [{ role: "user", content: "hi" }] }, {});
    expect(res.text).toBe("Hello there");
    expect(sentHeaders["Authorization"]).toBeUndefined();
  });

  it("warns and drops thinking levels instead of sending them", async () => {
    const { messages: warnings, restore } = captureWarnings();
    let sentBody: any = null;
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      sentBody = JSON.parse(req.body);
      return new Response(JSON.stringify(TEXT_RESPONSE), { status: 200 });
    };
    try {
      const provider = new OpenAICompatibleChatProvider("groq", { baseUrl: "https://api.groq.com/openai/v1" });
      await provider.generate(
        "m",
        { messages: [{ role: "user", content: "hi" }] },
        { apiKey: "k", thinking: { enabled: true, level: "high" } }
      );
      expect(sentBody.reasoning).toBeUndefined();
      expect(sentBody.reasoning_effort).toBeUndefined();
      expect(warnings.some((w) => w.includes("thinking level"))).toBe(true);
    } finally {
      restore();
    }
  });

  it("streams text + tool calls with usage and done", async () => {
    const chunks = [
      'data: {"id":"s1","choices":[{"delta":{"role":"assistant","content":"Hi"}}]}\n\n',
      'data: {"id":"s1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","function":{"name":"t","arguments":"{\\"a\\":1}"}}]}}]}\n\n',
      'data: {"id":"s1","choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":7,"completion_tokens":4,"total_tokens":11}}\n\n',
      "data: [DONE]\n\n",
    ];
    (globalThis as any).fetch = async () => {
      const stream = new ReadableStream({
        start(c) {
          for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    };
    const provider = new OpenAICompatibleChatProvider("groq", {
      baseUrl: "https://api.groq.com/openai/v1",
    });
    const s = provider.stream("m", { messages: [{ role: "user", content: "hi" }] }, { apiKey: "k" });
    const texts: string[] = [];
    for await (const e of s) {
      if (e.type === "text_delta" && e.delta) texts.push(e.delta);
    }
    const final = await s.result();
    expect(texts.join("")).toBe("Hi");
    expect(final.toolCalls?.length).toBe(1);
    expect(final.toolCalls?.[0]?.arguments).toEqual({ a: 1 });
    expect(final.finishReason).toBe("tool_calls");
    expect(final.usage.inputTokens).toBe(7);
  });

  it("surfaces HTTP errors concisely", async () => {
    mockJson({ error: { message: "model not found", code: "model_not_found" } }, 404);
    const provider = new OpenAICompatibleChatProvider("groq", {
      baseUrl: "https://api.groq.com/openai/v1",
    });
    const err = await provider
      .generate("nope", { messages: [{ role: "user", content: "hi" }] }, { apiKey: "k" })
      .then(() => null)
      .catch((e) => e);
    expect(err.name).toBe("ProviderError");
    expect(String(err.message)).toContain("[groq/nope] request failed (404): model not found");
  });

  it("does not disguise a provider error that merely mentions 'cancelled/aborted' as a user abort", async () => {
    const frame = 'data: {"error":{"message":"Your subscription was cancelled; upstream request aborted","code":402}}\n\n';
    (globalThis as any).fetch = async () => {
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(frame));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    };
    const provider = new OpenAICompatibleChatProvider("groq", { baseUrl: "https://api.groq.com/openai/v1" });
    const s = provider.stream("m", { messages: [{ role: "user", content: "hi" }] }, { apiKey: "k" });
    const err: any = await s.result().then(() => null, (e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).not.toBe("AbortError");
    expect(String(err.message)).toContain("Your subscription was cancelled");
  });

  it("a real caller abort is still reported as AbortError", async () => {
    (globalThis as any).fetch = async (_u: unknown, init: any) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" })));
      });
    const provider = new OpenAICompatibleChatProvider("groq", { baseUrl: "https://api.groq.com/openai/v1" });
    const ctrl = new AbortController();
    const s = provider.stream("m", { messages: [{ role: "user", content: "hi" }] }, { apiKey: "k", signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 5);
    const err: any = await s.result().then(() => null, (e) => e);
    expect(err.name).toBe("AbortError");
  });

  it("aliases and factory helpers resolve to the native class", () => {
    expect(createOpenAICompatibleProvider("groq")).toBeInstanceOf(OpenAICompatibleChatProvider);
    expect(createCustomProvider("groq")).toBeInstanceOf(OpenAICompatibleChatProvider);
    expect(CustomProvider).toBe(OpenAICompatibleChatProvider);
    expect(ensureCustomProvider("groq")).toBe(getProvider("groq"));
  });

  it("saves reasoning_content as providerSteps and resends it only in the current tool loop for the same provider", async () => {
    const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    (globalThis as any).fetch = async (_u: unknown, req: any) => {
      bodies.push(JSON.parse(req.body));
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            id: "ds-1",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  reasoning_content: "think step",
                  tool_calls: [{ id: "c1", type: "function", function: { name: "ping", arguments: "{}" } }],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify(TEXT_RESPONSE), { status: 200, headers: { "content-type": "application/json" } });
    };
    const deepseek = new OpenAICompatibleChatProvider("deepseek", { baseUrl: "https://api.deepseek.test/v1" });
    const first = await deepseek.generate("deepseek-reasoner", { messages: [{ role: "user", content: "go" }] }, { apiKey: "k" });
    expect(first.providerSteps).toEqual({ provider: "deepseek", steps: ["think step"] });

    // Same provider, current tool loop -> resends reasoning_content
    await deepseek.generate(
      "deepseek-reasoner",
      {
        messages: [
          { role: "user", content: "go" },
          {
            role: "assistant",
            providerSteps: first.providerSteps,
            content: [{ type: "tool_call", id: "c1", name: "ping", arguments: {} }],
          },
          { role: "tool", content: [{ type: "tool_result", id: "c1", name: "ping", result: "pong" }] },
        ],
      },
      { apiKey: "k" }
    );
    expect(bodies[1]?.messages.find((m) => m["role"] === "assistant")?.["reasoning_content"]).toBe("think step");

    // Older turn (before a new user message) -> omits reasoning_content
    await deepseek.generate(
      "deepseek-reasoner",
      {
        messages: [
          { role: "user", content: "go" },
          {
            role: "assistant",
            providerSteps: first.providerSteps,
            content: [{ type: "tool_call", id: "c1", name: "ping", arguments: {} }],
          },
          { role: "tool", content: [{ type: "tool_result", id: "c1", name: "ping", result: "pong" }] },
          { role: "assistant", content: "done" },
          { role: "user", content: "next" },
        ],
      },
      { apiKey: "k" }
    );
    expect(bodies[2]?.messages.find((m) => m["role"] === "assistant")?.["reasoning_content"]).toBeUndefined();

    // Different provider -> omits reasoning_content
    const other = new OpenAICompatibleChatProvider("other", { baseUrl: "https://api.other.test/v1" });
    await other.generate(
      "m",
      {
        messages: [
          { role: "user", content: "go" },
          {
            role: "assistant",
            providerSteps: first.providerSteps,
            content: [{ type: "tool_call", id: "c1", name: "ping", arguments: {} }],
          },
          { role: "tool", content: [{ type: "tool_result", id: "c1", name: "ping", result: "pong" }] },
        ],
      },
      { apiKey: "k" }
    );
    expect(bodies[3]?.messages.find((m) => m["role"] === "assistant")?.["reasoning_content"]).toBeUndefined();

    // Streamed reasoning_content is also captured into providerSteps
    const sse =
      'data: {"id":"ds-2","choices":[{"index":0,"delta":{"reasoning_content":"stream "}}]}\n\n' +
      'data: {"id":"ds-2","choices":[{"index":0,"delta":{"reasoning_content":"thought","content":"ok"},"finish_reason":"stop"}]}\n\n' +
      "data: [DONE]\n\n";
    (globalThis as any).fetch = async () =>
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    const streamed = await deepseek
      .stream("deepseek-reasoner", { messages: [{ role: "user", content: "hi" }] }, { apiKey: "k" })
      .result();
    expect(streamed.providerSteps).toEqual({ provider: "deepseek", steps: ["stream thought"] });
  });

  it("reports length for truncated tool calls in compat generate()", async () => {
    (globalThis as any).fetch = async () =>
      new Response(
        JSON.stringify({
          id: "c-cut",
          choices: [
            {
              index: 0,
              finish_reason: "length",
              message: {
                role: "assistant",
                content: "",
                tool_calls: [{ id: "tc_1", type: "function", function: { name: "lookup", arguments: '{"q":"cut' } }],
              },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    const p = new OpenAICompatibleChatProvider("groq", { baseUrl: "https://example.test/v1", apiKey: "k" });
    const res = await p.generate("m", { messages: [{ role: "user", content: "hi" }] });
    expect(res.finishReason).toBe("length");
  });

  it("keeps content_filter when a refusal text accompanies finish_reason content_filter", async () => {
    const body = {
      id: "c-cf",
      choices: [
        {
          index: 0,
          finish_reason: "content_filter",
          message: { role: "assistant", content: "", refusal: "blocked" },
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    (globalThis as any).fetch = async () =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    const p = new OpenAICompatibleChatProvider("groq", { baseUrl: "https://example.test/v1", apiKey: "k" });
    expect((await p.generate("m", { messages: [{ role: "user", content: "hi" }] })).finishReason).toBe("content_filter");

    const sse =
      'data: {"id":"c-cf2","choices":[{"index":0,"delta":{"refusal":"blocked"},"finish_reason":"content_filter"}]}\n\n' +
      "data: [DONE]\n\n";
    (globalThis as any).fetch = async () =>
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    expect((await p.stream("m", { messages: [{ role: "user", content: "hi" }] }).result()).finishReason).toBe(
      "content_filter"
    );
  });

  it("stores the same clamped tool-call id that it sends back in history", async () => {
    const rawId = "functions.get_weather:0";
    const bodies: Array<Record<string, unknown>> = [];
    (globalThis as any).fetch = async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            id: "c-id1",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [{ id: rawId, type: "function", function: { name: "weather", arguments: "{}" } }],
                },
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          id: "c-id2",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "sunny" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };
    const p = new OpenAICompatibleChatProvider("groq", { baseUrl: "https://example.test/v1", apiKey: "k" });
    const r1 = await p.generate("m", { messages: [{ role: "user", content: "weather?" }] });
    const storedId = r1.toolCalls![0]!.id;
    expect(storedId).not.toBe(rawId);
    await p.generate("m", {
      messages: [
        { role: "user", content: "weather?" },
        {
          role: "assistant",
          content: [{ type: "tool_call", id: storedId, name: "weather", arguments: {} }],
        },
        { role: "tool", content: [{ type: "tool_result", id: storedId, name: "weather", result: "sunny" }] },
      ],
    });
    const sentMsgs = bodies[1]!.messages as Array<Record<string, unknown>>;
    const sentCall = (sentMsgs[1]!.tool_calls as Array<{ id: string }>)[0]!;
    expect(sentCall.id).toBe(storedId);
    expect(sentMsgs[2]!.tool_call_id).toBe(storedId);
  });

  it("records only headers actually sent when sendSessionHeaders is false", async () => {
    let wireHeaders: Record<string, string> = {};
    (globalThis as any).fetch = async (_url: string, init: RequestInit) => {
      wireHeaders = init.headers as Record<string, string>;
      return new Response(
        JSON.stringify({
          id: "c-hdr",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };
    const p = new OpenAICompatibleChatProvider("groq", { baseUrl: "https://example.test/v1", apiKey: "k" });
    const res = await p.generate(
      "m",
      { messages: [{ role: "user", content: "hi" }] },
      { sessionId: "sess-1", sendSessionHeaders: false }
    );
    const recorded = res.raw?.request?.headers ?? {};
    expect(Object.keys(wireHeaders).some((k) => k.toLowerCase() === "x-session-id")).toBe(false);
    expect(Object.keys(recorded).some((k) => k.toLowerCase() === "x-session-id")).toBe(false);
    expect(Object.keys(recorded).some((k) => k.toLowerCase() === "x-client-request-id")).toBe(false);

    (globalThis as any).fetch = async (_url: string, init: RequestInit) => {
      wireHeaders = init.headers as Record<string, string>;
      return new Response(
        'data: {"id":"c-hdr2","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    };
    const streamed = await p
      .stream(
        "m",
        { messages: [{ role: "user", content: "hi" }] },
        { sessionId: "sess-2", sendSessionHeaders: false }
      )
      .result();
    const sRecorded = streamed.raw?.request?.headers ?? {};
    expect(Object.keys(sRecorded).some((k) => k.toLowerCase() === "x-session-id")).toBe(false);
    expect(Object.keys(sRecorded).some((k) => k.toLowerCase() === "x-client-request-id")).toBe(false);
  });

  it("caps non-2xx error bodies at ERROR_BODY_LIMIT (1 MB) in generate()", async () => {
    const big = "e".repeat(1024 * 1024 + 512);
    (globalThis as any).fetch = async () =>
      new Response(big, { status: 500, headers: { "content-type": "text/plain" } });
    const p = new OpenAICompatibleChatProvider("groq", { baseUrl: "https://example.test/v1", apiKey: "k" });
    await expect(
      p.generate("m", { messages: [{ role: "user", content: "hi" }] }, { maxRetries: 0 })
    ).rejects.toThrow(/1 MB|too large|exceed/i);
  });

  it("pairs plain-string tool messages with unanswered call ids and skips bridge turns for empty user messages", async () => {
    let sent: { messages: Array<Record<string, unknown>> } | undefined;
    (globalThis as any).fetch = async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body)) as { messages: Array<Record<string, unknown>> };
      return new Response(
        JSON.stringify({
          id: "c-pair",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };
    const p = new OpenAICompatibleChatProvider("groq", { baseUrl: "https://example.test/v1", apiKey: "k" });
    await p.generate("m", {
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: [
            { type: "tool_call", id: "call_A", name: "lookup", arguments: { q: "a" } },
            { type: "tool_call", id: "call_B", name: "lookup", arguments: { q: "b" } },
          ],
        },
        { role: "tool", content: [{ type: "tool_result", id: "call_A", name: "lookup", result: "ans-a" }] },
        { role: "tool", name: "lookup", content: "ans-b" },
        { role: "user", content: "" },
        { role: "user", content: "next" },
      ],
    });
    const toolMsgs = sent!.messages.filter((m) => m["role"] === "tool");
    expect(toolMsgs.map((m) => m["tool_call_id"])).toEqual(["call_A", "call_B"]);
    const bridges = sent!.messages.filter((m) => m["role"] === "assistant" && typeof m["content"] === "string");
    expect(bridges).toHaveLength(1);
  });
});
