import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { GoogleInteractionsProvider, clearInteractionChains } from "../src/providers/google.ts";
import { throwGoogleHttpError } from "../src/providers/google-image.ts";
import { telemetryBus } from "../src/telemetry.ts";
import {
  parseStreamedToolArguments,
  mapThinkingLevelToGoogle,
  mapServiceTierToGoogle,
  resolveCache,
  normalizeToolChoice,
  noteProviderTurn,
  lastProviderFor,
  isMixedProviderSession,
  clearSessionRouting,
  clearEmittedWarnings,
} from "../src/providers.ts";
import { getProvider, resolveModel } from "../src/providers/registry.ts";
import { mockFetchOnce, captureWarnings } from "./helpers.ts";

const ORIGINAL_FETCH = globalThis.fetch;



const TEXT_INTERACTION = {
  id: "v1_test123",
  object: "interaction",
  model: "gemini-3.5-flash-lite",
  status: "completed",
  created: "2026-09-22T00:00:00Z",
  updated: "2026-09-22T00:00:00Z",
  service_tier: "standard",
  steps: [
    { type: "thought", signature: "sig_abc" },
    { type: "model_output", content: [{ type: "text", text: "Hello there" }] },
  ],
  usage: {
    total_tokens: 10,
    total_input_tokens: 7,
    total_output_tokens: 3,
    total_cached_tokens: 2,
    total_thought_tokens: 1,
    total_tool_use_tokens: 0,
  },
};

const TOOL_INTERACTION = {
  ...TEXT_INTERACTION,
  id: "v1_tool1",
  status: "requires_action",
  steps: [
    { type: "thought", signature: "sig_x" },
    { type: "function_call", id: "call_1", name: "get_weather", arguments: { location: "Paris" } },
  ],
};

describe("Canonical provider contract", () => {
  it("maps thinking levels for Google (xhigh clamps, none warns, dynamic omits)", () => {
    const w = captureWarnings();
    try {
      expect(mapThinkingLevelToGoogle("low")).toEqual({ level: "low" });
      expect(mapThinkingLevelToGoogle("dynamic")).toEqual({});
      expect(mapThinkingLevelToGoogle(undefined)).toEqual({});
      expect(mapThinkingLevelToGoogle("xhigh")).toEqual({ level: "high" });
      expect(mapThinkingLevelToGoogle("none")).toEqual({});
      expect(w.messages.some((m) => m.includes("xhigh") || m.includes("high"))).toBe(true);
      expect(w.messages.some((m) => m.includes("none") || m.includes("off"))).toBe(true);
    } finally {
      w.restore();
    }
  });

  it("maps service tier (omit = standard)", () => {
    expect(mapServiceTierToGoogle("flex")).toBe("flex");
    expect(mapServiceTierToGoogle("priority")).toBe("priority");
    expect(mapServiceTierToGoogle(undefined)).toBeUndefined();
  });

  it("keeps Google on implicit caching: other cache values warn and are dropped", () => {
    clearEmittedWarnings();
    const w = captureWarnings();
    try {
      expect(resolveCache("google", "12h", ["implicit"], "google/gemini-3.5-flash-lite")).toBeUndefined();
      expect(resolveCache("google", "implicit", ["implicit"], "google/x")).toBe("implicit");
      expect(resolveCache("google", undefined, ["implicit"], "google/x")).toBeUndefined();
      expect(w.messages.length).toBe(1);
      expect(w.messages[0]).toMatch(/google.*cache.*"implicit"/i);
    } finally {
      w.restore();
      clearEmittedWarnings();
    }
  });

  it("normalizes tool choice without inventing modes", () => {
    expect(normalizeToolChoice(undefined, ["a"])).toBeUndefined();
    expect(normalizeToolChoice("auto", ["a"])).toBeUndefined();
    expect(normalizeToolChoice("none", ["a"])).toEqual({ mode: "none" });
    expect(normalizeToolChoice("required", ["a", "b"])).toEqual({ mode: "any", tools: ["a", "b"] });
    expect(normalizeToolChoice({ type: "function", function: { name: "a" } }, ["a"])).toEqual({
      mode: "any",
      tools: ["a"],
    });
  });

  it("tracks provider switches per session", () => {
    clearSessionRouting("sess-1");
    expect(lastProviderFor("sess-1")).toBeUndefined();
    noteProviderTurn("sess-1", "google");
    expect(lastProviderFor("sess-1")).toBe("google");
    expect(isMixedProviderSession("sess-1")).toBe(false);
    noteProviderTurn("sess-1", "openai");
    expect(isMixedProviderSession("sess-1")).toBe(true);
    clearSessionRouting("sess-1");
  });

  it("emits each distinct warning once (no per-turn spam)", () => {
    clearEmittedWarnings();
    const w = captureWarnings();
    try {
      resolveCache("google", "12h", ["implicit"], "google/m");
      resolveCache("google", "12h", ["implicit"], "google/m");
      resolveCache("google", "12h", ["implicit"], "google/m");
      expect(w.messages.length).toBe(1);
    } finally {
      w.restore();
      clearEmittedWarnings();
    }
  });

  it("reconstructs streamed tool arguments (empty start + full delta, split partials, garbage)", () => {
    // Raw wire case: step.start carries {} and one delta carries complete JSON.
    expect(parseStreamedToolArguments("{}", '{"location":"Paris"}')).toEqual({ location: "Paris" });
    // Genuinely split partials still concatenate.
    expect(parseStreamedToolArguments('{"loc', 'ation":"Paris"}')).toEqual({ location: "Paris" });
    // Start-only complete call (no deltas).
    expect(parseStreamedToolArguments('{"a":1}', "")).toEqual({ a: 1 });
    // Unparseable stream degrades to {raw} for the existing Zod retry hint.
    expect(parseStreamedToolArguments("{bad", "!!!")).toEqual({ __truncated_raw: "{bad!!!" });
  });
});

describe("GoogleInteractionsProvider (REST, mocked)", () => {
  beforeEach(() => {
    clearInteractionChains();
    clearSessionRouting();
  });
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    clearInteractionChains();
    clearSessionRouting();
  });

  it("is registered for google/gemini prefixes", () => {
    expect(getProvider("google")).toBeInstanceOf(GoogleInteractionsProvider);
    expect(getProvider("gemini")).toBeInstanceOf(GoogleInteractionsProvider);
    const r = resolveModel("google/gemini-3.5-flash-lite");
    expect(r.provider.id).toBe("google");
    expect(r.modelId).toBe("gemini-3.5-flash-lite");
  });

  it("generates text and maps usage/ids without client-generated ids", async () => {
    let sentBody: any = null;
    let sentUrl = "";
    (globalThis as any).fetch = async (url: unknown, req: any) => {
      sentUrl = String(url);
      sentBody = JSON.parse(req.body);
      return new Response(JSON.stringify(TEXT_INTERACTION), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    const res = await provider.generate(
      "gemini-3.5-flash-lite",
      { messages: [{ role: "user", content: "Hi" }] },
      { apiKey: "k", sessionId: "s-text" }
    );
    expect(res.text).toBe("Hello there");
    expect(res.responseId).toBe("v1_test123");
    expect(res.thoughtSignature).toBe("sig_abc");
    expect(res.usage.inputTokens).toBe(7);
    expect(res.usage.outputTokens).toBe(4); // 3 output + 1 thought: Google bills thoughts as output
    expect(res.usage.cachedTokens).toBe(2);
    expect(res.usage.thinkingTokens).toBe(1);
    expect(res.finishReason).toBe("stop");
    // No client-generated ids anywhere in the request.
    expect(JSON.stringify(sentBody)).not.toContain("previous_interaction_id");
    expect(sentBody.model).toBe("gemini-3.5-flash-lite");
    expect(sentUrl).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
  });

  it("trims provider trailing blank lines when assembling thinking (no edge-tripling)", async () => {
    // Raw captures (e.g. 02-system-thinking.json) show summaries trailing
    // with `"...\n\n\n"`. Joining steps raw yields triple newlines in the
    // <think> block; trimming per-step keeps single-blank separation.
    mockFetchOnce({
      ...TEXT_INTERACTION,
      id: "v1_trim",
      steps: [
        { type: "thought", signature: "sig_1", summary: [{ type: "text", text: "Hello\n\n\n" }] },
        { type: "thought", signature: "sig_2", summary: [{ type: "text", text: "\nWorld\n" }] },
        { type: "model_output", content: [{ type: "text", text: "Hi" }] },
      ],
    });
    const provider = new GoogleInteractionsProvider();
    const res = await provider.generate(
      "m",
      { messages: [{ role: "user", content: "Hi" }] },
      { apiKey: "k", sessionId: "s-trim" }
    );
    expect(res.text).toBe("Hi");
    expect(res.thinking).toBe("Hello\nWorld");
    expect(res.thinking).not.toContain("\n\n\n");
  });

  it("returns function calls with requires_action and chains via previous_interaction_id", async () => {
    const bodies: any[] = [];
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      const b = JSON.parse(req.body);
      bodies.push(b);
      const payload = b.previous_interaction_id ? TEXT_INTERACTION : TOOL_INTERACTION;
      return new Response(JSON.stringify(payload), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    const turn1 = await provider.generate(
      "gemini-3.5-flash-lite",
      { messages: [{ role: "user", content: "Weather in Paris?" }] },
      {
        apiKey: "k",
        sessionId: "s-chain",
        tools: [{ name: "get_weather", description: "d", parameters: { type: "object", properties: {} } }],
      }
    );
    expect(turn1.finishReason).toBe("tool_calls");
    expect(turn1.toolCalls?.[0]?.name).toBe("get_weather");
    expect(turn1.toolCalls?.[0]?.id).toBe("call_1");

    const turn2 = await provider.generate(
      "gemini-3.5-flash-lite",
      {
        messages: [
          { role: "user", content: "Weather in Paris?" },
          {
            role: "assistant",
            content: [
              { type: "tool_call", id: "call_1", name: "get_weather", arguments: { location: "Paris" } },
            ],
          },
          {
            role: "tool",
            name: "get_weather",
            content: [{ type: "tool_result", id: "call_1", name: "get_weather", result: "21C" }],
          },
        ],
      },
      {
        apiKey: "k",
        sessionId: "s-chain",
        tools: [{ name: "get_weather", description: "d", parameters: { type: "object", properties: {} } }],
      }
    );
    expect(turn2.text).toBe("Hello there");
    expect(bodies[1].previous_interaction_id).toBe("v1_tool1");
    // function_result echoes the provider call id; no invented ids.
    expect(JSON.stringify(bodies[1].input)).toContain("call_1");
  });

  it("chained turn after tools + a mid-run steer still sends the function_result (then the steer)", async () => {
    const bodies: any[] = [];
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      const b = JSON.parse(req.body);
      bodies.push(b);
      const payload = b.previous_interaction_id ? TEXT_INTERACTION : TOOL_INTERACTION;
      return new Response(JSON.stringify(payload), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    const tools = [{ name: "get_weather", description: "d", parameters: { type: "object", properties: {} } }];
    await provider.generate(
      "gemini-3.5-flash-lite",
      { messages: [{ role: "user", content: "Weather in Paris?" }] },
      { apiKey: "k", sessionId: "s-steer", tools }
    );
    await provider.generate(
      "gemini-3.5-flash-lite",
      {
        messages: [
          { role: "user", content: "Weather in Paris?" },
          { role: "assistant", content: [{ type: "tool_call", id: "call_1", name: "get_weather", arguments: {} }] },
          { role: "tool", name: "get_weather", content: [{ type: "tool_result", id: "call_1", name: "get_weather", result: "21C" }] },
          { role: "user", content: "also check Rome" }, // steer injected after the tool results
        ],
      },
      { apiKey: "k", sessionId: "s-steer", tools }
    );
    expect(bodies[1].previous_interaction_id).toBe("v1_tool1");
    const steps = bodies[1].input;
    expect(Array.isArray(steps)).toBe(true);
    expect(steps.map((s: any) => s.type)).toEqual(["function_result", "user_input"]);
    expect(steps[0].call_id).toBe("call_1");
    expect(steps[1].content[0].text).toBe("also check Rome");
  });

  it("falls back to stateless full history after a provider switch", async () => {
    const bodies: any[] = [];
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      const b = JSON.parse(req.body);
      bodies.push(b);
      return new Response(JSON.stringify(TEXT_INTERACTION), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    noteProviderTurn("s-switch", "openai"); // another provider served last
    await provider.generate(
      "gemini-3.5-flash-lite",
      {
        messages: [
          { role: "user", content: "Hi" },
          { role: "assistant", content: [{ type: "text", text: "Hello" }] },
          { role: "user", content: "Again" },
        ],
      },
      { apiKey: "k", sessionId: "s-switch" }
    );
    expect(bodies[0].store).toBe(false);
    expect(bodies[0].previous_interaction_id).toBeUndefined();
    expect(Array.isArray(bodies[0].input)).toBe(true);
  });

  it("sends full history (chainable) when a session has history but no chain yet", async () => {
    // Restored chat session after a restart, or the turn right after a
    // provider switch: multi-message history with no interaction chain must
    // not collapse to the latest turn alone. Default store (not false) so the
    // response establishes a fresh chain for the next turn.
    clearInteractionChains("s-restore");
    clearSessionRouting("s-restore");
    let sentBody: any = null;
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      sentBody = JSON.parse(req.body);
      return new Response(JSON.stringify(TEXT_INTERACTION), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    await provider.generate(
      "gemini-3.5-flash-lite",
      {
        systemPrompt: "Be concise.",
        messages: [
          { role: "user", content: "Hi" },
          { role: "assistant", content: [{ type: "text", text: "Hello" }] },
          { role: "user", content: "Again" },
        ],
      },
      { apiKey: "k", sessionId: "s-restore" }
    );
    expect(Array.isArray(sentBody.input)).toBe(true);
    expect(sentBody.input.length).toBeGreaterThan(1);
    expect(sentBody.previous_interaction_id).toBeUndefined();
    expect(sentBody.store).toBeUndefined();
    expect(JSON.stringify(sentBody.input)).toContain("Again");
  });

  it("clamps provider-reported cached tokens to input (never >100% hit rate)", async () => {
    mockFetchOnce({
      ...TEXT_INTERACTION,
      id: "v1_skewed",
      usage: {
        total_tokens: 13500,
        total_input_tokens: 1300,
        total_output_tokens: 2600,
        total_cached_tokens: 12200,
        total_thought_tokens: 0,
      },
    });
    const provider = new GoogleInteractionsProvider();
    const res = await provider.generate(
      "m",
      { messages: [{ role: "user", content: "Hi" }] },
      { apiKey: "k", sessionId: "s-clamp" }
    );
    expect(res.usage.inputTokens).toBe(1300);
    expect(res.usage.cachedTokens).toBeLessThanOrEqual(res.usage.inputTokens);
    expect(res.usage.cachedTokens).toBe(1300);
  });

  it("normalizes Google errors concisely while preserving raw payload", async () => {
    mockFetchOnce({ error: { message: "bad level", code: "invalid_request" } }, { status: 400 });
    const provider = new GoogleInteractionsProvider();
    const err = await provider
      .generate("x", { messages: [{ role: "user", content: "x" }] }, { apiKey: "k" })
      .then(() => null)
      .catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toContain("[google/x]");
    expect(String(err.message)).toContain("bad level");
  });

  it("points a 401 at the base_urls.google setting, not the removed GOOGLE_BASE_URL variable (chat and image calls)", async () => {
    mockFetchOnce({ error: { message: "API key not valid", code: "unauthenticated" } }, { status: 401 });
    const chat = await new GoogleInteractionsProvider()
      .generate("x", { messages: [{ role: "user", content: "x" }] }, { apiKey: "k" })
      .then(() => null)
      .catch((e) => e);
    let image: unknown;
    try {
      const body = '{"error":{"message":"API key not valid"}}';
      throwGoogleHttpError(401, "https://g.test/v1beta/interactions", body, "x", {});
    } catch (e) {
      image = e;
    }
    for (const err of [chat, image]) {
      expect(String((err as Error).message)).toContain("the base_urls.google setting");
      expect(String((err as Error).message)).not.toContain("GOOGLE_BASE_URL");
    }
  });

  it("requires an API key instead of failing opaquely", async () => {
    const provider = new GoogleInteractionsProvider();
    const err = await provider
      .generate("x", { messages: [{ role: "user", content: "x" }] }, { env: {} })
      .then(() => null)
      .catch((e) => e);
    expect(String(err?.message ?? err)).toMatch(/GEMINI_API_KEY|API key/);
  });

  it("streams text + usage via SSE", async () => {
    const sse = [
      'event: interaction.created',
      'data: {"interaction":{"id":"v1_s","status":"in_progress","object":"interaction","model":"m"},"event_type":"interaction.created"}',
      "",
      "event: step.start",
      'data: {"index":0,"step":{"type":"thought"},"event_type":"step.start"}',
      "",
      "event: step.delta",
      'data: {"index":0,"delta":{"signature":"sig_s","type":"thought_signature"},"event_type":"step.delta"}',
      "",
      "event: step.stop",
      'data: {"index":0,"event_type":"step.stop"}',
      "",
      "event: step.start",
      'data: {"index":1,"step":{"type":"model_output"},"event_type":"step.start"}',
      "",
      "event: step.delta",
      'data: {"index":1,"delta":{"text":"Hi","type":"text"},"event_type":"step.delta"}',
      "",
      "event: step.stop",
      'data: {"index":1,"event_type":"step.stop"}',
      "",
      "event: interaction.completed",
      'data: {"interaction":{"id":"v1_s","status":"completed","usage":{"total_tokens":3,"total_input_tokens":2,"total_output_tokens":1,"total_cached_tokens":0,"total_thought_tokens":0}},"event_type":"interaction.completed"}',
      "",
      "event: done",
      "data: [DONE]",
      "",
    ].join("\n");
    (globalThis as any).fetch = async () => {
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    };
    const provider = new GoogleInteractionsProvider();
    const stream = provider.stream(
      "m",
      { messages: [{ role: "user", content: "Hi" }] },
      { apiKey: "k", sessionId: "s-sse" }
    );
    const seen: string[] = [];
    for await (const e of stream) seen.push(e.type);
    const final = await stream.result();
    expect(final.text).toBe("Hi");
    expect(final.thoughtSignature).toBe("sig_s");
    expect(final.responseId).toBe("v1_s");
    expect(seen).toContain("text_delta");
    expect(seen).toContain("done");
    expect(final.raw.response?.status).toBe(200);
  });

  it("keeps text and thought summary carried on step.start (docs/thinking.md wire)", async () => {
    const sse = [
      "event: step.start",
      'data: {"index":0,"step":{"signature":"","summary":[{"text":"Evaluating","type":"text"}],"type":"thought"},"event_type":"step.start"}',
      "",
      "event: step.delta",
      'data: {"index":0,"delta":{"signature":"sig_ss","type":"thought_signature"},"event_type":"step.delta"}',
      "",
      "event: step.start",
      'data: {"index":1,"step":{"content":[{"text":"Based on the clues, here","type":"text"}],"type":"model_output"},"event_type":"step.start"}',
      "",
      "event: step.delta",
      'data: {"index":1,"delta":{"text":" is the answer.","type":"text"},"event_type":"step.delta"}',
      "",
      "event: interaction.completed",
      'data: {"interaction":{"id":"v1_ss","status":"completed","usage":{"total_tokens":3,"total_input_tokens":2,"total_output_tokens":1}},"event_type":"interaction.completed"}',
      "",
    ].join("\n");
    (globalThis as any).fetch = async () => new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    const stream = new GoogleInteractionsProvider().stream("m", { messages: [{ role: "user", content: "Q" }] }, { apiKey: "k" });
    const deltas: string[] = [];
    for await (const e of stream) if (e.type === "text_delta") deltas.push(e.delta!);
    const final = await stream.result();
    expect(deltas).toEqual(["Based on the clues, here", " is the answer."]);
    expect(final.text).toBe("Based on the clues, here is the answer.");
    expect(final.thinking).toBe("Evaluating");
    expect(final.thoughtSignature).toBe("sig_ss");
  });

  it("keeps cumulative usage from step.stop when the stream is cut before interaction.completed", async () => {
    const sse = [
      "event: step.start",
      'data: {"index":0,"step":{"type":"model_output"},"event_type":"step.start"}',
      "",
      "event: step.delta",
      'data: {"index":0,"delta":{"text":"partial","type":"text"},"event_type":"step.delta"}',
      "",
      "event: step.stop",
      'data: {"index":0,"event_type":"step.stop","usage":{"total_tokens":40,"total_input_tokens":30,"total_output_tokens":10,"total_cached_tokens":5},"step_usage":{"total_tokens":10}}',
      "",
    ].join("\n");
    (globalThis as any).fetch = async () => new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    const stream = new GoogleInteractionsProvider().stream("m", { messages: [{ role: "user", content: "Q" }] }, { apiKey: "k" });
    for await (const _ of stream) {}
    const final = await stream.result();
    expect(final.text).toBe("partial");
    expect(final.usage.inputTokens).toBe(30);
    expect(final.usage.outputTokens).toBe(10);
    expect(final.usage.cachedTokens).toBe(5);
  });

  it("streams tool calls with empty-start + full-delta args (live wire shape)", async () => {
    const sse = [
      "event: interaction.created",
      'data: {"interaction":{"id":"v1_t","status":"in_progress","object":"interaction","model":"m"},"event_type":"interaction.created"}',
      "",
      "event: step.start",
      'data: {"index":0,"step":{"type":"thought"},"event_type":"step.start"}',
      "",
      "event: step.delta",
      'data: {"index":0,"delta":{"signature":"sig_t","type":"thought_signature"},"event_type":"step.delta"}',
      "",
      "event: step.stop",
      'data: {"index":0,"event_type":"step.stop"}',
      "",
      "event: step.start",
      'data: {"index":1,"step":{"id":"call_9","type":"function_call","name":"get_weather","arguments":{}},"event_type":"step.start"}',
      "",
      "event: step.delta",
      'data: {"index":1,"delta":{"arguments":"{\\"location\\":\\"Paris\\"}","type":"arguments_delta"},"event_type":"step.delta"}',
      "",
      "event: step.stop",
      'data: {"index":1,"event_type":"step.stop"}',
      "",
      "event: interaction.completed",
      'data: {"interaction":{"id":"v1_t","status":"requires_action","usage":{"total_tokens":5,"total_input_tokens":4,"total_output_tokens":1,"total_cached_tokens":0,"total_thought_tokens":0}},"event_type":"interaction.completed"}',
      "",
      "event: done",
      "data: [DONE]",
      "",
    ].join("\n");
    (globalThis as any).fetch = async () => {
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    };
    const provider = new GoogleInteractionsProvider();
    const stream = provider.stream(
      "m",
      { messages: [{ role: "user", content: "Weather?" }] },
      { apiKey: "k", sessionId: "s-sse-tools" }
    );
    const toolEvents: any[] = [];
    for await (const e of stream) {
      if (e.type === "tool_call_complete") toolEvents.push(e.toolCall);
    }
    const final = await stream.result();
    expect(final.finishReason).toBe("tool_calls");
    expect(toolEvents.length).toBe(1);
    expect(toolEvents[0].name).toBe("get_weather");
    expect(toolEvents[0].arguments).toEqual({ location: "Paris" });
    expect(final.toolCalls?.[0]?.arguments).toEqual({ location: "Paris" });
  });

  it("a stream cut in the arguments after a `{}` start gives a cut-off call, not empty arguments", async () => {
    const sse = [
      "event: step.start",
      'data: {"index":0,"step":{"id":"call_cut","type":"function_call","name":"send_email","arguments":{}},"event_type":"step.start"}',
      "",
      "event: step.delta",
      'data: {"index":0,"delta":{"arguments":"{\\"to\\":\\"a@b.c\\"","type":"arguments_delta"},"event_type":"step.delta"}',
      "",
      "event: step.stop",
      'data: {"index":0,"event_type":"step.stop"}',
      "",
      "event: interaction.completed",
      'data: {"interaction":{"id":"v1_cut","status":"incomplete","usage":{"total_tokens":5,"total_input_tokens":4,"total_output_tokens":1}},"event_type":"interaction.completed"}',
      "",
      "event: done",
      "data: [DONE]",
      "",
    ].join("\n");
    (globalThis as any).fetch = async () => new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    const stream = new GoogleInteractionsProvider().stream("m", { messages: [{ role: "user", content: "Mail it" }] }, { apiKey: "k", sessionId: "s-sse-cut" });
    for await (const _ of stream) {
      // drain
    }
    const final = await stream.result();
    expect(final.toolCalls?.[0]?.arguments).toEqual({ __truncated_raw: '{}{"to":"a@b.c"' });
    expect(final.toolCalls?.[0]?.rawArguments).toBe('{}{"to":"a@b.c"');
  });

  it("stores canonical rawArguments for empty-start + full-delta streams (no {}{} artifact)", async () => {
    const sse = [
      "event: step.start",
      'data: {"index":0,"step":{"id":"call_c","type":"function_call","name":"w","arguments":{}},"event_type":"step.start"}',
      "",
      "event: step.delta",
      'data: {"index":0,"delta":{"arguments":"{\\"a\\":1}","type":"arguments_delta"},"event_type":"step.delta"}',
      "",
      "event: interaction.completed",
      'data: {"interaction":{"id":"v1_c","status":"requires_action","usage":{"total_tokens":3,"total_input_tokens":2,"total_output_tokens":1}},"event_type":"interaction.completed"}',
      "",
      "event: done",
      "data: [DONE]",
      "",
    ].join("\n");
    (globalThis as any).fetch = async () => {
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    };
    const provider = new GoogleInteractionsProvider();
    const stream = provider.stream(
      "m",
      { messages: [{ role: "user", content: "Hi" }] },
      { apiKey: "k", sessionId: "s-canon" }
    );
    const toolEvents: any[] = [];
    for await (const e of stream) {
      if (e.type === "tool_call_complete") toolEvents.push(e.toolCall);
    }
    await stream.result();
    expect(toolEvents.length).toBe(1);
    // The winning candidate, not the "{}{...}" concatenation.
    expect(toolEvents[0].rawArguments).toBe('{"a":1}');
    expect(JSON.parse(toolEvents[0].rawArguments)).toEqual(toolEvents[0].arguments);
  });

  it("surfaces SSE error events instead of resolving empty success", async () => {
    const sse = [
      "event: interaction.created",
      'data: {"interaction":{"id":"v1_e","status":"in_progress","object":"interaction","model":"m"},"event_type":"interaction.created"}',
      "",
      "event: error",
      'data: {"error":{"message":"Rate limit exceeded for model m.","code":"rate_limit_exceeded"},"event_type":"error"}',
      "",
      "event: done",
      "data: [DONE]",
      "",
    ].join("\n");
    (globalThis as any).fetch = async () => {
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    };
    const provider = new GoogleInteractionsProvider();
    const stream = provider.stream(
      "m",
      { messages: [{ role: "user", content: "Hi" }] },
      { apiKey: "k", sessionId: "s-sse-err" }
    );
    const seen: string[] = [];
    let iteratedError: unknown = null;
    try {
      for await (const e of stream) seen.push(e.type);
    } catch (e) {
      iteratedError = e;
    }
    const resultError: unknown = await stream.result().then(
      () => null,
      (e: unknown) => e
    );
    expect(String((resultError as Error)?.message ?? resultError)).toContain("Rate limit");
    expect(iteratedError ?? resultError).toBeTruthy();
  });

  it("falls back to stateless full history when another provider served last", async () => {
    clearSessionRouting("s-mixed");
    noteProviderTurn("s-mixed", "openrouter");
    let sentBody: any = null;
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      sentBody = JSON.parse(req.body);
      return new Response(
        JSON.stringify({
          id: "v1_mixed",
          status: "completed",
          steps: [{ type: "model_output", content: [{ type: "text", text: "ok" }] }],
          usage: { total_tokens: 3, total_input_tokens: 2, total_output_tokens: 1 },
        }),
        { status: 200 }
      );
    };
    const provider = new GoogleInteractionsProvider();
    const res = await provider.generate(
      "m",
      {
        messages: [
          { role: "user", content: "Hi" },
          { role: "assistant", content: [{ type: "text", text: "Hello" }] },
          { role: "user", content: "Again" },
        ],
      },
      { apiKey: "k", sessionId: "s-mixed" }
    );
    expect(res.text).toBe("ok");
    expect(sentBody.store).toBe(false);
    expect(sentBody.previous_interaction_id).toBeUndefined();
    expect(Array.isArray(sentBody.input)).toBe(true);
    clearSessionRouting("s-mixed");
  });
});

describe("GoogleInteractionsProvider chain expiry & self-heal (mocked)", () => {
  beforeEach(() => {
    clearInteractionChains();
    clearSessionRouting();
  });
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    clearInteractionChains();
    clearSessionRouting();
  });

  const HISTORY = {
    messages: [
      { role: "user", content: "Hi" },
      { role: "assistant", content: [{ type: "text", text: "Hello" }] },
      { role: "user", content: "Again" },
    ],
  } as any;

  it("gates expired chains locally instead of wasting an RTT (free tier defaults to 23h)", async () => {
    const bodies: any[] = [];
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      bodies.push(JSON.parse(req.body));
      return new Response(JSON.stringify(TEXT_INTERACTION), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    await provider.generate("m", { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", sessionId: "s-ttl" });
    const realNow = Date.now;
    (Date as any).now = () => realNow() + 24 * 3600 * 1000;
    try {
      await provider.generate("m", HISTORY, { apiKey: "k", sessionId: "s-ttl" });
    } finally {
      (Date as any).now = realNow;
    }
    // Expired pointer dropped locally: full-history reseed, no chained id.
    expect(bodies[1].previous_interaction_id).toBeUndefined();
    expect(Array.isArray(bodies[1].input)).toBe(true);
    expect(bodies[1].store).toBeUndefined();
  });

  it("keeps chains inside the paid-tier window (googleTier: paid)", async () => {
    const bodies: any[] = [];
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      bodies.push(JSON.parse(req.body));
      return new Response(JSON.stringify(TEXT_INTERACTION), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    await provider.generate("m", { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", sessionId: "s-tier" });
    const realNow = Date.now;
    (Date as any).now = () => realNow() + 50 * 24 * 3600 * 1000;
    try {
      await provider.generate("m", HISTORY, { apiKey: "k", sessionId: "s-tier", googleTier: "paid" });
    } finally {
      (Date as any).now = realNow;
    }
    expect(bodies[1].previous_interaction_id).toBe("v1_test123");
  });

  it("self-heals a 404 chained pointer with one full-history retry and replaces the chain", async () => {
    const bodies: any[] = [];
    let calls = 0;
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      calls++;
      bodies.push(JSON.parse(req.body));
      if (calls === 2) {
        return new Response(JSON.stringify({ error: { code: "not_found", message: "The requested resource was not found." } }), { status: 404 });
      }
      const id = calls === 1 ? "v1_seed" : calls === 3 ? "v1_healed" : "v1_next";
      return new Response(JSON.stringify({ ...TEXT_INTERACTION, id }), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    await provider.generate("m", { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", sessionId: "s-heal" });
    const res = await provider.generate("m", HISTORY, { apiKey: "k", sessionId: "s-heal" });
    expect(res.text).toBe("Hello there");
    // Call 2 used the dead pointer; call 3 reseeded without it.
    expect(bodies[1].previous_interaction_id).toBe("v1_seed");
    expect(bodies[2].previous_interaction_id).toBeUndefined();
    expect(Array.isArray(bodies[2].input)).toBe(true);
    // The healed chain is live: the next turn chains to the new id.
    await provider.generate("m", HISTORY, { apiKey: "k", sessionId: "s-heal" });
    expect(bodies[3].previous_interaction_id).toBe("v1_healed");
  });

  it("does not retry chain-less 404s", async () => {
    let calls = 0;
    (globalThis as any).fetch = async () => {
      calls++;
      return new Response(JSON.stringify({ error: { code: "not_found", message: "The requested resource was not found." } }), { status: 404 });
    };
    const provider = new GoogleInteractionsProvider();
    await expect(
      provider.generate("m", { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", sessionId: "s-nochain" })
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("re-sends system_instruction and tools on chained turns (interaction-scoped params)", async () => {
    const bodies: any[] = [];
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      bodies.push(JSON.parse(req.body));
      return new Response(JSON.stringify(TEXT_INTERACTION), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    const tools = [{ name: "w", description: "d", parameters: { type: "object", properties: {} } }];
    await provider.generate("m", { systemPrompt: "Be concise.", messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", sessionId: "s-scoped", tools });
    await provider.generate("m", { systemPrompt: "Be concise.", ...HISTORY }, { apiKey: "k", sessionId: "s-scoped", tools });
    expect(bodies[1].previous_interaction_id).toBe("v1_test123");
    expect(bodies[1].system_instruction).toBe("Be concise.");
    expect(Array.isArray(bodies[1].tools)).toBe(true);
  });

  it("clears the dead chain and marks retryable on SSE not_found", async () => {
    const okSse = [
      "event: interaction.created",
      'data: {"interaction":{"id":"v1_sse_chain","status":"in_progress","object":"interaction","model":"m"},"event_type":"interaction.created"}',
      "",
      "event: step.delta",
      'data: {"index":0,"delta":{"text":"hi","type":"text"},"event_type":"step.delta"}',
      "",
      "event: interaction.completed",
      'data: {"interaction":{"id":"v1_sse_chain","status":"completed","usage":{"total_tokens":3,"total_input_tokens":2,"total_output_tokens":1}},"event_type":"interaction.completed"}',
      "",
      "event: done",
      "data: [DONE]",
      "",
    ].join("\n");
    const errSse = [
      "event: error",
      'data: {"error":{"code":"not_found","message":"Failed to get completed interaction: Result not found."},"event_type":"error"}',
      "",
      "event: done",
      "data: [DONE]",
      "",
    ].join("\n");
    let calls = 0;
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      calls++;
      try { JSON.parse(req.body); } catch {}
      const sse = calls === 1 ? okSse : errSse;
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    };
    const provider = new GoogleInteractionsProvider();
    const seed = provider.stream("m", { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", sessionId: "s-sse-evict" });
    const seedRes = await seed.result();
    expect(seedRes.responseId).toBe("v1_sse_chain");
    const stream = provider.stream("m", HISTORY, { apiKey: "k", sessionId: "s-sse-evict" });
    try { for await (const _e of stream) { /* drain */ } } catch {}
    const err = await stream.result().then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeTruthy();
    expect((err as any)?.retryable).toBe(true);
    // Dead pointer was cleared: the next turn reseeds without it.
    let reseeded: any = null;
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      reseeded = JSON.parse(req.body);
      return new Response(JSON.stringify(TEXT_INTERACTION), { status: 200 });
    };
    await provider.generate("m", HISTORY, { apiKey: "k", sessionId: "s-sse-evict" });
    expect(reseeded.previous_interaction_id).toBeUndefined();
    expect(Array.isArray(reseeded.input)).toBe(true);
  });

  it("alerts when input tokens shrink turn-over-turn (dropped chain without rehydration)", async () => {
    const seen: unknown[] = [];
    const off = telemetryBus.onEvent((e) => void seen.push(e.data));
    let calls = 0;
    (globalThis as any).fetch = async () => {
      calls++;
      const usage =
        calls === 1
          ? { total_tokens: 150, total_input_tokens: 100, total_output_tokens: 50, total_cached_tokens: 0, total_thought_tokens: 0 }
          : { total_tokens: 12, total_input_tokens: 10, total_output_tokens: 2, total_cached_tokens: 0, total_thought_tokens: 0 };
      return new Response(JSON.stringify({ ...TEXT_INTERACTION, id: `v1_tok${calls}`, usage }), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    await provider.generate("m", { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", sessionId: "s-tok" });
    await provider.generate("m", HISTORY, { apiKey: "k", sessionId: "s-tok" });
    off();
    expect(seen.some((d: any) => d?.type === "interaction_history_shrink")).toBe(true);
  });
});

describe("GoogleInteractionsProvider generation floor & failure handling (mocked)", () => {
  beforeEach(() => {
    clearInteractionChains();
    clearSessionRouting();
  });
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    clearInteractionChains();
    clearSessionRouting();
  });

  it("rejects Gemini 1.x/2.x without any network call (minimum: Gemini 3)", async () => {
    let calls = 0;
    (globalThis as any).fetch = async () => {
      calls++;
      return new Response(JSON.stringify(TEXT_INTERACTION), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    for (const id of ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-pro", "google/gemini-2.5-flash-lite"]) {
      await expect(
        provider.generate(id, { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", sessionId: "s-floor" })
      ).rejects.toThrow(/Gemini 3/);
    }
    expect(calls).toBe(0);
  });

  it("fails streams on legacy generation ids without any network call", async () => {
    let calls = 0;
    (globalThis as any).fetch = async () => {
      calls++;
      return new Response("{}", { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    const stream = provider.stream("gemini-2.0-flash", { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", sessionId: "s-floor-sse" });
    try { for await (const _e of stream) { /* drain */ } } catch {}
    const err = await stream.result().then(
      () => null,
      (e: unknown) => e
    );
    expect(String((err as Error)?.message ?? err)).toMatch(/Gemini 3/);
    expect(calls).toBe(0);
  });

  it("throws (never empty success) on failed interactions", async () => {
    (globalThis as any).fetch = async () => {
      return new Response(
        JSON.stringify({
          ...TEXT_INTERACTION,
          id: "v1_failed",
          status: "failed",
          error: { message: "Safety block triggered.", code: "safety" },
        }),
        { status: 200 }
      );
    };
    const provider = new GoogleInteractionsProvider();
    await expect(
      provider.generate("m", { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", sessionId: "s-failed" })
    ).rejects.toThrow(/Safety block triggered/);
  });

  it("fails streams on failed interaction.completed instead of empty stop", async () => {
    const sse = [
      "event: interaction.created",
      'data: {"interaction":{"id":"v1_f","status":"in_progress","object":"interaction","model":"m"},"event_type":"interaction.created"}',
      "",
      "event: interaction.completed",
      'data: {"interaction":{"id":"v1_f","status":"failed","error":{"message":"Safety block triggered.","code":"safety"}},"event_type":"interaction.completed"}',
      "",
      "event: done",
      "data: [DONE]",
      "",
    ].join("\n");
    (globalThis as any).fetch = async () => {
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    };
    const provider = new GoogleInteractionsProvider();
    const stream = provider.stream("m", { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", sessionId: "s-failed-sse" });
    try { for await (const _e of stream) { /* drain */ } } catch {}
    const err = await stream.result().then(
      () => null,
      (e: unknown) => e
    );
    expect(String((err as Error)?.message ?? err)).toMatch(/Safety block triggered/);
  });

  it("maps incomplete to length (truncation, not stop)", async () => {
    (globalThis as any).fetch = async () => {
      return new Response(JSON.stringify({ ...TEXT_INTERACTION, id: "v1_inc", status: "incomplete" }), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    const res = await provider.generate("m", { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", sessionId: "s-inc" });
    expect(res.finishReason).toBe("length");
  });

  it("skips foreign-provider thinking on replay, keeps google ones", async () => {
    const bodies: any[] = [];
    (globalThis as any).fetch = async (_url: unknown, req: any) => {
      bodies.push(JSON.parse(req.body));
      return new Response(JSON.stringify(TEXT_INTERACTION), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    await provider.generate(
      "m",
      {
        messages: [
          { role: "user", content: "Hi" },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "foreign reasoning", thoughtSignature: "sig-foreign", thoughtSignatureProvider: "openai" } as never,
              { type: "thinking", thinking: "own reasoning", thoughtSignature: "sig-own", thoughtSignatureProvider: "google" } as never,
            ],
          },
          { role: "user", content: "Again" },
        ],
      },
      { apiKey: "k", sessionId: "s-sig" }
    );
    const thoughts = (bodies[0].input as any[]).filter((s) => s.type === "thought");
    expect(thoughts.length).toBe(1);
    expect(thoughts[0].signature).toBe("sig-own");
    expect(thoughts[0].summary).toEqual([{ type: "text", text: "own reasoning" }]);
  });
});

describe("model switch mid-session", () => {
  it("reseeds from full history, chains again afterwards, and raises no false history-shrink anomaly", async () => {
    const { Agent, telemetryBus } = await import("../src/index.ts");
    const { clearInteractionChains } = await import("../src/providers/google.ts");
    clearInteractionChains();
    const bodies: any[] = [];
    const usages = [
      { total_tokens: 1050, total_input_tokens: 1000, total_output_tokens: 50 },
      { total_tokens: 1100, total_input_tokens: 1050, total_output_tokens: 50, total_cached_tokens: 950 },
      { total_tokens: 700, total_input_tokens: 650, total_output_tokens: 50 }, // new model, smaller tokenizer count, cache gone
      { total_tokens: 760, total_input_tokens: 700, total_output_tokens: 60, total_cached_tokens: 600 },
    ];
    let n = 0;
    const fn = (async (_u: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `v1_${n + 1}`, status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "ok" }] }], usage: usages[n++] }), { status: 200 });
    }) as any;
    const anomalies: string[] = [];
    const off = telemetryBus.onEvent((e) => { if (e.code === "interaction_history_shrink") anomalies.push(e.code); });
    try {
      const agent = new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", fetch: fn });
      await agent.run("hello");
      await agent.run("again");
      (agent as any).modelStringOrSpec = "google/gemini-3.5-flash";
      const first = await agent.run("after switch");
      await agent.run("more");
      expect(bodies.map((b) => b.previous_interaction_id ?? null)).toEqual([null, "v1_1", null, "v1_3"]);
      expect(Array.isArray(bodies[2].input)).toBe(true); // full history on the switch turn
      expect(first.usage.cachedTokens).toBe(0);
      // priced with the NEW model's rates: 650 in @ $1.50/M + 50 out @ $9/M
      expect(first.usage.cost?.totalCost).toBeCloseTo((650 * 1.5 + 50 * 9) / 1e6, 9);
      expect(anomalies).toEqual([]);
    } finally {
      off();
      clearInteractionChains();
    }
  });
});

describe("Google thought tokens are billed as output", () => {
  it("prices output + thought tokens (usage from a real thinking session)", async () => {
    const { Agent } = await import("../src/index.ts");
    const fn = (async () =>
      new Response(JSON.stringify({ id: "v1_t", status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "ok" }] }], usage: { total_tokens: 1593, total_input_tokens: 1240, total_output_tokens: 85, total_thought_tokens: 268 } }), { status: 200 })) as any;
    const res = await new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", fetch: fn }).run("hi");
    expect(res.usage.outputTokens).toBe(353);
    expect(res.usage.thinkingTokens).toBe(268);
    expect(res.usage.totalTokens).toBe(1593);
    // 1240 in @ $0.30/M + (85 + 268) out @ $2.50/M
    expect(res.usage.cost?.totalCost).toBeCloseTo(0.001255, 6); // 1254.5 micro-USD, rounded to whole micro-USD
  });
});

describe("Google media inputs (documented MIME types, URLs, YouTube)", () => {
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    clearInteractionChains();
    clearSessionRouting();
  });

  // Captures the Interactions request body; any other URL is served as a media download.
  function captureInput(downloads: Record<string, { body: string; type: string }> = {}) {
    const seen = { body: null as any, apiCalls: 0, downloads: [] as string[] };
    (globalThis as any).fetch = async (url: unknown, req: any) => {
      const u = String(url);
      if (u.includes("/interactions")) {
        seen.apiCalls++;
        seen.body = JSON.parse(req.body);
        return new Response(JSON.stringify(TEXT_INTERACTION), { status: 200 });
      }
      seen.downloads.push(u);
      const d = downloads[u]!;
      return new Response(d.body, { status: 200, headers: { "Content-Type": d.type } });
    };
    return seen;
  }

  const send = (content: any[]) =>
    new GoogleInteractionsProvider().generate("m", { messages: [{ role: "user", content }] }, { apiKey: "k" });

  it("passes public https URLs of URL-supported types as uri without downloading them", async () => {
    const seen = captureInput();
    await send([
      { type: "file", file: "https://example.com/paper.pdf" },
      { type: "image", image: "https://example.com/cat.png" },
      { type: "video", video: "https://example.com/clip.mov" },
    ]);
    expect(seen.downloads).toEqual([]);
    expect(seen.body.input).toEqual([
      { type: "document", uri: "https://example.com/paper.pdf", mime_type: "application/pdf" },
      { type: "image", uri: "https://example.com/cat.png", mime_type: "image/png" },
      { type: "video", uri: "https://example.com/clip.mov", mime_type: "video/quicktime" },
    ]);
  });

  it("passes YouTube, Files API and gs:// links as uri", async () => {
    const seen = captureInput();
    await send([
      { type: "video", video: "https://www.youtube.com/watch?v=9hE5-98ZeCg" },
      { type: "file", file: "https://generativelanguage.googleapis.com/v1beta/files/abc123", mimeType: "application/pdf" },
      { type: "image", image: "gs://bucket/scones.jpg" },
    ]);
    expect(seen.downloads).toEqual([]);
    expect(seen.body.input).toEqual([
      { type: "video", uri: "https://www.youtube.com/watch?v=9hE5-98ZeCg" },
      { type: "document", uri: "https://generativelanguage.googleapis.com/v1beta/files/abc123", mime_type: "application/pdf" },
      { type: "image", uri: "gs://bucket/scones.jpg", mime_type: "image/jpeg" },
    ]);
  });

  it("sends a video's processing mode, and rejects an unknown one before the network", async () => {
    const seen = captureInput();
    await send([
      { type: "video", video: "https://www.youtube.com/watch?v=9hE5-98ZeCg", processing: "agentic", resolution: "low" },
      { type: "video", video: "https://example.com/clip.mp4", processing: "static" },
      { type: "video", video: "https://example.com/other.mp4" },
    ]);
    expect(seen.body.input).toEqual([
      { type: "video", uri: "https://www.youtube.com/watch?v=9hE5-98ZeCg", resolution: "low", processing: "agentic" },
      { type: "video", uri: "https://example.com/clip.mp4", mime_type: "video/mp4", processing: "static" },
      { type: "video", uri: "https://example.com/other.mp4", mime_type: "video/mp4" },
    ]);
    const calls = seen.apiCalls;
    await expect(send([{ type: "video", video: "https://example.com/clip.mp4", processing: "smart" }])).rejects.toMatchObject({
      name: "ValidationError",
    });
    expect(seen.apiCalls).toBe(calls);
  });

  it("keeps processing_call and processing_result steps in the replayed history", async () => {
    const steps = [
      { type: "thought", signature: "s1", summary: [{ type: "text", text: "Looking at the transcript" }] },
      { type: "processing_call", id: "call_01", signature: "sig_call_01" },
      { type: "processing_result", call_id: "call_01", signature: "sig_result_01" },
      { type: "model_output", content: [{ type: "text", text: "It is about pelicans." }] },
    ];
    const bodies: any[] = [];
    (globalThis as any).fetch = async (_u: unknown, req: any) => {
      bodies.push(JSON.parse(req.body));
      return new Response(JSON.stringify({ ...TEXT_INTERACTION, id: `v1_${bodies.length}`, steps }), { status: 200 });
    };
    const provider = new GoogleInteractionsProvider();
    const first = await provider.generate("gemini-3.5-flash", { messages: [{ role: "user", content: "summarise" }] }, { apiKey: "k" });
    expect(first.text).toBe("It is about pelicans.");
    expect(first.providerSteps?.steps).toEqual(steps);
    // A reseed (no live chain) replays the stored steps verbatim, processing steps included.
    clearInteractionChains();
    await provider.generate(
      "gemini-3.5-flash",
      {
        messages: [
          { role: "user", content: "summarise" },
          { role: "assistant", content: "It is about pelicans.", providerSteps: first.providerSteps },
          { role: "user", content: "again" },
        ],
      },
      { apiKey: "k" }
    );
    expect(bodies[1].input.filter((x: any) => x.type.startsWith("processing_") || x.type === "thought")).toEqual(steps.slice(0, 3));
  });

  it("recognises Files API links on /v1 and /v1beta, but not look-alike hosts or other paths", async () => {
    // Audio is never fetched by Google, so only a real Files API link can travel as a uri; anything else is downloaded and inlined.
    const seen = captureInput({
      "https://generativelanguage.googleapis.com.evil.example/v1beta/files/x": { body: "ID3abc", type: "audio/mpeg" },
      "https://generativelanguage.googleapis.com/v1beta/models/x": { body: "ID3abc", type: "audio/mpeg" },
    });
    await send([
      { type: "audio", audio: "https://generativelanguage.googleapis.com/v1/files/abc123", mimeType: "audio/wav" },
      { type: "audio", audio: "https://generativelanguage.googleapis.com/v1beta/files/def456", mimeType: "audio/wav" },
      { type: "audio", audio: "https://generativelanguage.googleapis.com.evil.example/v1beta/files/x" },
      { type: "audio", audio: "https://generativelanguage.googleapis.com/v1beta/models/x" },
    ]);
    const [a, b, c, d] = seen.body.input as Array<Record<string, unknown>>;
    expect(a).toEqual({ type: "audio", uri: "https://generativelanguage.googleapis.com/v1/files/abc123", mime_type: "audio/wav" });
    expect(b).toEqual({ type: "audio", uri: "https://generativelanguage.googleapis.com/v1beta/files/def456", mime_type: "audio/wav" });
    expect(c!["data"]).toBeDefined();
    expect(c!["uri"]).toBeUndefined();
    expect(d!["data"]).toBeDefined();
  });

  it("downloads and inlines audio URLs (Google never fetches audio) and bare MIME parameters", async () => {
    const seen = captureInput({
      "https://example.com/talk.mp3": { body: "ID3abc", type: "audio/mpeg" },
      "http://example.com/data.csv": { body: "a,b\n1,2", type: "text/csv; charset=utf-8" },
    });
    await send([
      { type: "audio", audio: "https://example.com/talk.mp3" },
      { type: "file", file: "http://example.com/data.csv" },
    ]);
    expect(seen.downloads).toEqual(["https://example.com/talk.mp3", "http://example.com/data.csv"]);
    expect(seen.body.input.map((b: any) => [b.type, b.mime_type, typeof b.data])).toEqual([
      ["audio", "audio/mpeg", "string"],
      ["document", "text/csv", "string"],
    ]);
  });

  it("renames inline MIME aliases to Google's names (.mov -> video/mov)", async () => {
    const seen = captureInput();
    await send([{ type: "video", video: new Uint8Array([0, 0, 0, 20]), mimeType: "video/quicktime" }]);
    expect(seen.body.input).toEqual([{ type: "video", mime_type: "video/mov", data: "AAAAFA==" }]);
  });

  it("rejects unsupported inline types before any network call", async () => {
    const seen = captureInput();
    const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    await expect(send([{ type: "file", file: new Uint8Array([1, 2, 3]), mimeType: docx }])).rejects.toThrow(
      /Google reads only PDF and CSV documents/
    );
    await expect(send([{ type: "image", image: new Uint8Array([1, 2, 3]), mimeType: "image/svg+xml" }])).rejects.toThrow(
      /Google does not accept image type "image\/svg\+xml"/
    );
    expect(seen.apiCalls).toBe(0);
  });
});

describe("Google exact replay of recorded steps", () => {
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    clearInteractionChains();
    clearSessionRouting();
  });

  it("records the raw output steps of a REST turn", async () => {
    mockFetchOnce(TOOL_INTERACTION);
    const res = await new GoogleInteractionsProvider().generate("m", { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k" });
    expect(res.providerSteps).toEqual({ provider: "google", steps: TOOL_INTERACTION.steps });
  });

  it("assembles a streamed turn into the same steps the server would return", async () => {
    const sse = [
      "event: step.start",
      'data: {"index":0,"step":{"signature":"","summary":[{"text":"Plan","type":"text"}],"type":"thought"},"event_type":"step.start"}',
      "",
      "event: step.delta",
      'data: {"index":0,"delta":{"content":{"text":" more","type":"text"},"type":"thought_summary"},"event_type":"step.delta"}',
      "",
      "event: step.delta",
      'data: {"index":0,"delta":{"signature":"sig_r","type":"thought_signature"},"event_type":"step.delta"}',
      "",
      "event: step.start",
      'data: {"index":1,"step":{"content":[{"text":"Hel","type":"text"}],"type":"model_output"},"event_type":"step.start"}',
      "",
      "event: step.delta",
      'data: {"index":1,"delta":{"text":"lo","type":"text"},"event_type":"step.delta"}',
      "",
      "event: step.start",
      'data: {"index":2,"step":{"id":"call_r","type":"function_call","name":"w","arguments":{}},"event_type":"step.start"}',
      "",
      "event: step.delta",
      'data: {"index":2,"delta":{"arguments":"{\\"a\\":1}","type":"arguments_delta"},"event_type":"step.delta"}',
      "",
      "event: interaction.completed",
      'data: {"interaction":{"id":"v1_r","status":"requires_action","usage":{"total_tokens":3,"total_input_tokens":2,"total_output_tokens":1}},"event_type":"interaction.completed"}',
      "",
    ].join("\n");
    (globalThis as any).fetch = async () => new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    const stream = new GoogleInteractionsProvider().stream("m", { messages: [{ role: "user", content: "Q" }] }, { apiKey: "k" });
    const final = await stream.result();
    expect(final.providerSteps?.steps).toEqual([
      { signature: "sig_r", summary: [{ text: "Plan more", type: "text" }], type: "thought" },
      { content: [{ text: "Hello", type: "text" }], type: "model_output" },
      { id: "call_r", type: "function_call", name: "w", arguments: { a: 1 } },
    ]);
    expect(final.toJSON()).not.toHaveProperty("providerSteps");
  });

  it("reseeds history with the recorded steps verbatim (Agent run, restart, session round trip)", async () => {
    const { Agent, tool } = await import("../src/index.ts");
    const { serializeSession, deserializeSession } = await import("../src/session/store.ts");
    const bodies: any[] = [];
    let n = 0;
    const fn = (async (_u: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify(n++ === 0 ? TOOL_INTERACTION : TEXT_INTERACTION), { status: 200 });
    }) as any;
    const getWeather = tool({ name: "get_weather", description: "d", parameters: { type: "object", properties: {} }, execute: () => "21C" });
    const agent = new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", fetch: fn, tools: [getWeather] });
    await agent.run("Weather in Paris?");
    const assistant = agent.context.messages.find((m) => m.providerSteps);
    expect(assistant?.providerSteps?.steps).toEqual(TOOL_INTERACTION.steps);
    const restored = deserializeSession(serializeSession(agent.exportSession()));
    expect(restored?.messages.find((m) => m.providerSteps)?.providerSteps).toEqual(assistant!.providerSteps);

    clearInteractionChains(); // a restart loses the server chain: the next turn sends full history
    await agent.run("And Rome?");
    const input = bodies[2].input as any[];
    expect(bodies[2].previous_interaction_id).toBeUndefined();
    expect(input.map((s) => s.type)).toEqual(["user_input", "thought", "function_call", "function_result", "thought", "model_output", "user_input"]);
    expect(input.slice(1, 3)).toEqual(TOOL_INTERACTION.steps);
    expect(input.slice(4, 6)).toEqual(TEXT_INTERACTION.steps);
  });

  it("keeps a signature-only thought for every legacy turn, not just the first", async () => {
    let body: any = null;
    (globalThis as any).fetch = async (_u: unknown, req: any) => {
      body = JSON.parse(req.body);
      return new Response(JSON.stringify(TEXT_INTERACTION), { status: 200 });
    };
    await new GoogleInteractionsProvider().generate(
      "m",
      {
        messages: [
          { role: "user", content: "Hi" },
          { role: "assistant", content: [{ type: "thinking", thinking: "t1", thoughtSignature: "sig1" }, { type: "text", text: "A" }] },
          { role: "user", content: "Next" },
          { role: "assistant", content: [{ type: "tool_call", id: "c2", name: "w", arguments: {} }], thoughtSignature: "sig2" },
          { role: "tool", name: "w", content: [{ type: "tool_result", id: "c2", name: "w", result: "ok" }] },
        ],
      },
      { apiKey: "k" }
    );
    const signatures = (body.input as any[]).filter((s) => s.type === "thought").map((s) => s.signature);
    expect(signatures).toEqual(["sig1", "sig2"]);
  });
});

describe("Google tool calling matches the documented wire (function-calling.md + api-ref)", () => {
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    clearInteractionChains();
    clearSessionRouting();
  });

  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it("declares a Zod tool as {type, name, description, parameters} in the OpenAPI subset", async () => {
    const { Agent, tool } = await import("../src/index.ts");
    const { z } = await import("zod");
    let body: any = null;
    const fn = (async (_u: string, init: any) => ((body = JSON.parse(init.body)), reply(TEXT_INTERACTION))) as any;
    const temp = tool({
      name: "get_current_temperature",
      description: "Gets the current temperature for a given location.",
      input: z.object({ location: z.string().describe("The city name") }),
      execute: () => "21C",
    });
    await new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", fetch: fn, tools: [temp] }).run("Hi");
    expect(body.tools).toEqual([
      {
        type: "function",
        name: "get_current_temperature",
        description: "Gets the current temperature for a given location.",
        parameters: { type: "object", properties: { location: { type: "string", description: "The city name" } }, required: ["location"] },
      },
    ]);
  });

  it("maps toolChoice to generation_config.tool_choice.allowed_tools", async () => {
    const bodies: any[] = [];
    (globalThis as any).fetch = async (_u: unknown, req: any) => (bodies.push(JSON.parse(req.body)), reply(TEXT_INTERACTION));
    const tools = ["a", "b"].map((name) => ({ name, description: "d", parameters: { type: "object", properties: {} } }));
    const provider = new GoogleInteractionsProvider();
    for (const toolChoice of ["required", "none", { type: "function", function: { name: "b" } }] as const) {
      await provider.generate("m", { messages: [{ role: "user", content: "Hi" }] }, { apiKey: "k", tools, toolChoice });
    }
    expect(bodies.map((b) => b.generation_config.tool_choice)).toEqual([
      { allowed_tools: { mode: "any", tools: ["a", "b"] } },
      { allowed_tools: { mode: "none" } },
      { allowed_tools: { mode: "any", tools: ["b"] } },
    ]);
  });

  it("runs parallel calls and chains ONLY their function_result steps back, is_error on the failed one", async () => {
    const { Agent, tool } = await import("../src/index.ts");
    const PARALLEL = {
      ...TEXT_INTERACTION,
      id: "v1_par",
      status: "requires_action",
      steps: [
        { type: "thought", signature: "sig_p" },
        { type: "function_call", id: "call_a", name: "power_disco_ball", arguments: { power: true } },
        { type: "function_call", id: "call_b", name: "dim_lights", arguments: { brightness: 0.5 } },
      ],
    };
    const bodies: any[] = [];
    const fn = (async (_u: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      return reply(bodies.length === 1 ? PARALLEL : TEXT_INTERACTION);
    }) as any;
    const received: Record<string, unknown> = {};
    const power = tool({ name: "power_disco_ball", description: "d", parameters: { type: "object", properties: {} }, execute: (a) => ((received.power = a), "on") });
    const dim = tool({
      name: "dim_lights",
      description: "d",
      parameters: { type: "object", properties: {} },
      execute: (a) => {
        received.dim = a;
        throw new Error("bulb offline");
      },
    });
    const res = await new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", fetch: fn, tools: [power, dim] }).run("Party mode");
    expect(res.toolCalls.map((c) => c.id)).toEqual(["call_a", "call_b"]);
    expect(received).toEqual({ power: { power: true }, dim: { brightness: 0.5 } });
    expect(bodies[1].previous_interaction_id).toBe("v1_par");
    expect(bodies[1].input).toEqual([
      { type: "function_result", name: "power_disco_ball", call_id: "call_a", result: [{ type: "text", text: "on" }] },
      { type: "function_result", name: "dim_lights", call_id: "call_b", result: [{ type: "text", text: expect.stringContaining("bulb offline") }], is_error: true },
    ]);
  });

  it("treats a function_call without arguments as a zero-argument call (REST and stream)", async () => {
    mockFetchOnce({ ...TOOL_INTERACTION, steps: [{ type: "function_call", id: "call_z", name: "get_time" }] });
    const rest = await new GoogleInteractionsProvider().generate("m", { messages: [{ role: "user", content: "Time?" }] }, { apiKey: "k" });
    expect(rest.toolCalls).toEqual([{ id: "call_z", name: "get_time", arguments: {}, rawArguments: "{}" }]);

    const sse = [
      "event: step.start",
      'data: {"index":0,"step":{"id":"call_z","type":"function_call","name":"get_time","arguments":{}},"event_type":"step.start"}',
      "",
      "event: interaction.completed",
      'data: {"interaction":{"id":"v1_z","status":"requires_action","usage":{"total_tokens":2,"total_input_tokens":1,"total_output_tokens":1}},"event_type":"interaction.completed"}',
      "",
    ].join("\n");
    (globalThis as any).fetch = async () => new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    const streamed = await new GoogleInteractionsProvider().stream("m", { messages: [{ role: "user", content: "Time?" }] }, { apiKey: "k" }).result();
    expect(streamed.toolCalls.map((c) => c.arguments)).toEqual([{}]);
  });
});

describe("Gemini 4 long decode through background interactions (long-decode.md, background-execution.md)", () => {
  const LONG = { apiKey: "k", maxOutputTokens: 262_144 };
  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const sseReply = (lines: string[]) => new Response(lines.join("\n"), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  const fast = () => {
    const p = new GoogleInteractionsProvider();
    p.pollDelaysMs = [1, 1];
    return p;
  };
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    clearInteractionChains();
    clearSessionRouting();
  });

  it("sends background: true only for Gemini 4 above 65,536 tokens and fails fast for other models", async () => {
    const bodies: any[] = [];
    (globalThis as any).fetch = async (_u: unknown, req: any) => (bodies.push(JSON.parse(req.body)), reply(TEXT_INTERACTION));
    const p = fast();
    const hi = { messages: [{ role: "user", content: "Hi" }] } as any;
    await p.generate("gemini-4-argon", hi, { apiKey: "k", maxOutputTokens: 65_536 });
    await p.generate("gemini-3.5-flash", hi, { apiKey: "k", maxOutputTokens: 8_192 });
    expect(bodies.map((b) => b.background)).toEqual([undefined, undefined]);
    expect(p.isLongRunning("gemini-4-argon", LONG)).toBe(true);
    expect(p.isLongRunning("gemini-4-argon", { maxOutputTokens: 65_536 })).toBe(false);
    await expect(p.generate("gemini-3.5-flash", hi, LONG)).rejects.toThrow(/above Google's 65536 limit; only Gemini 4/);
    expect(bodies.length).toBe(2);

    // A provider-switch turn keeps storage on: background with store:false is a documented 400.
    noteProviderTurn("s-bg-switch", "openai");
    const history = { messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello" }, { role: "user", content: "Prove it" }] } as any;
    await p.generate("gemini-4-argon", history, { ...LONG, sessionId: "s-bg-switch" });
    expect(bodies[2]).toMatchObject({ background: true, generation_config: { max_output_tokens: 262_144 } });
    expect(bodies[2].store).toBeUndefined();
  });

  it("polls until completed and joins every model_output hop", async () => {
    const calls: string[] = [];
    const statuses = ["in_progress", "completed"];
    (globalThis as any).fetch = async (u: unknown, req: any) => {
      calls.push(`${req.method} ${String(u)}`);
      if (req.method === "POST") return reply({ id: "v1_bg", status: "queued" });
      const status = statuses.shift();
      return reply(
        status === "completed"
          ? { id: "v1_bg", status, steps: [{ type: "model_output", content: [{ type: "text", text: "Part 1. " }] }, { type: "model_output", content: [{ type: "text", text: "Part 2." }] }], usage: { total_tokens: 9, total_input_tokens: 4, total_output_tokens: 5 } }
          : { id: "v1_bg", status }
      );
    };
    const res = await fast().generate("gemini-4-argon", { messages: [{ role: "user", content: "Prove it" }] }, { ...LONG, sessionId: "s-bg" });
    expect(res.text).toBe("Part 1. Part 2.");
    expect(res.finishReason).toBe("stop");
    expect(calls).toEqual([
      "POST https://generativelanguage.googleapis.com/v1beta/interactions",
      "GET https://generativelanguage.googleapis.com/v1beta/interactions/v1_bg",
      "GET https://generativelanguage.googleapis.com/v1beta/interactions/v1_bg",
    ]);
  });

  it("cancels the background interaction when the caller aborts while it runs", async () => {
    const calls: string[] = [];
    const controller = new AbortController();
    (globalThis as any).fetch = async (u: unknown, req: any) => {
      calls.push(`${req.method} ${String(u)}`);
      if (String(u).endsWith("/cancel")) return reply({ id: "v1_bg", status: "cancelled" });
      if (req.method === "GET") controller.abort();
      return reply({ id: "v1_bg", status: req.method === "POST" ? "queued" : "in_progress" });
    };
    const err = await fast()
      .generate("gemini-4-argon", { messages: [{ role: "user", content: "Prove it" }] }, { ...LONG, signal: controller.signal })
      .catch((e) => e);
    expect(err?.name).toBe("AbortError");
    await new Promise((r) => setTimeout(r, 5));
    expect(calls).toContain("POST https://generativelanguage.googleapis.com/v1beta/interactions/v1_bg/cancel");
  });

  // A provider whose background job never gets past `broken`: what the status check or the resume answers with.
  const givingUp = (create: () => Response, broken: () => Response) => {
    const calls: string[] = [];
    (globalThis as any).fetch = async (u: unknown, req: any) => {
      calls.push(`${req.method} ${String(u).replace(/^.*\/v1beta/, "")}`);
      if (String(u).endsWith("/cancel")) return reply({ id: "v1_up", status: "cancelled" });
      return req.method === "POST" ? create() : broken();
    };
    const cancelled = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return calls.filter((c) => c === "POST /interactions/v1_up/cancel").length;
    };
    return { calls, cancelled };
  };
  const once = { ...LONG, maxRetries: 0 };
  const ask = { messages: [{ role: "user" as const, content: "Prove it" }] };

  it("cancels the background job when it gives up on the status checks", async () => {
    for (const status of [503, 404]) {
      const job = givingUp(
        () => reply({ id: "v1_up", status: "queued" }),
        () => new Response('{"error":{"message":"down"}}', { status })
      );
      await expect(fast().generate("gemini-4-argon", ask, once)).rejects.toThrow();
      expect(await job.cancelled()).toBe(1);
    }
  });

  it("cancels the background job when its stream cannot be resumed", async () => {
    const created = () => sseReply(['data: {"interaction":{"id":"v1_up","status":"in_progress"},"event_type":"interaction.created","event_id":"evt_1"}', "", ""]);
    const endings: Array<() => Response> = [
      () => sseReply([""]), // every resume brings nothing: the reconnects run out
      () => new Response('{"error":{"message":"down"}}', { status: 503 }),
      () => sseReply(['data: {"error":{"message":"boom","code":"internal"},"event_type":"error"}', "", ""]),
    ];
    for (const broken of endings) {
      const job = givingUp(created, broken);
      await expect(fast().stream("gemini-4-argon", ask, once).result()).rejects.toThrow();
      expect(await job.cancelled()).toBe(1);
    }
  });

  it("keeps a background stream's job when one resume fails and the next one works", async () => {
    let resumes = 0;
    const job = givingUp(
      () => sseReply(['data: {"interaction":{"id":"v1_up","status":"in_progress"},"event_type":"interaction.created","event_id":"evt_1"}', "", ""]),
      () =>
        ++resumes === 1
          ? new Response('{"error":{"message":"down"}}', { status: 503 })
          : sseReply([
              'data: {"index":0,"step":{"type":"model_output"},"event_type":"step.start","event_id":"evt_2"}',
              "",
              'data: {"index":0,"delta":{"text":"done","type":"text"},"event_type":"step.delta","event_id":"evt_3"}',
              "",
              'data: {"interaction":{"id":"v1_up","status":"completed"},"event_type":"interaction.completed","event_id":"evt_4"}',
              "",
              "",
            ])
    );
    expect((await fast().stream("gemini-4-argon", ask, once).result()).text).toBe("done");
    expect(await job.cancelled()).toBe(0);
  });

  it("cancels a job that a stream request was answered with while still running", async () => {
    const job = givingUp(
      () => new Response('{"id":"v1_up","status":"in_progress"}', { status: 200, headers: { "Content-Type": "application/json" } }),
      () => reply({})
    );
    await expect(fast().stream("gemini-4-argon", ask, once).result()).rejects.toThrow();
    expect(await job.cancelled()).toBe(1);
  });

  it("resumes a dropped background stream from the last event_id and reads it to the end", async () => {
    const urls: string[] = [];
    (globalThis as any).fetch = async (u: unknown) => {
      urls.push(String(u));
      if (urls.length === 1) {
        return sseReply([
          "event: interaction.created",
          'data: {"interaction":{"id":"v1_bgs","status":"in_progress"},"event_type":"interaction.created","event_id":"evt_1"}',
          "",
          "event: step.start",
          'data: {"index":0,"step":{"type":"model_output"},"event_type":"step.start","event_id":"evt_2"}',
          "",
          "event: step.delta",
          'data: {"index":0,"delta":{"text":"Long ","type":"text"},"event_type":"step.delta","event_id":"evt_3"}',
          "",
        ]); // connection drops here: no interaction.completed
      }
      return sseReply([
        "event: step.delta",
        'data: {"index":0,"delta":{"text":"answer.","type":"text"},"event_type":"step.delta","event_id":"evt_4"}',
        "",
        "event: interaction.completed",
        'data: {"interaction":{"id":"v1_bgs","status":"completed","usage":{"total_tokens":3,"total_input_tokens":2,"total_output_tokens":1}},"event_type":"interaction.completed","event_id":"evt_5"}',
        "",
      ]);
    };
    const final = await fast().stream("gemini-4-argon", { messages: [{ role: "user", content: "Q" }] }, LONG).result();
    expect(final.text).toBe("Long answer.");
    expect(final.providerSteps?.steps).toEqual([{ type: "model_output", content: [{ type: "text", text: "Long answer." }] }]);
    expect(urls).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/interactions?alt=sse",
      "https://generativelanguage.googleapis.com/v1beta/interactions/v1_bgs?stream=true&last_event_id=evt_3",
    ]);
  });

  it("an Agent run outlives requestTimeoutMs: each HTTP call is timed, not the whole background run", async () => {
    const { Agent, getProvider } = await import("../src/index.ts");
    const google = getProvider("google") as GoogleInteractionsProvider;
    const saved = google.pollDelaysMs;
    google.pollDelaysMs = [60, 60];
    let gets = 0;
    const fn = (async (_u: string, init: any) =>
      init.method === "POST"
        ? reply({ id: "v1_agent", status: "queued" })
        : reply(++gets < 3 ? { id: "v1_agent", status: "in_progress" } : { ...TEXT_INTERACTION, id: "v1_agent" })) as any;
    try {
      const agent = new Agent({ model: "google/gemini-4-argon", apiKey: "k", fetch: fn, maxOutputTokens: 262_144, limits: { requestTimeoutMs: 50 } });
      const res = await agent.run("Prove it");
      expect(res.text).toBe("Hello there");
      expect(gets).toBe(3);
    } finally {
      google.pollDelaysMs = saved;
    }
  });
});

describe("Google per-media resolution (media-resolution.md, api-ref MediaResolution)", () => {
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
  });

  it("sends resolution on image and video blocks, inline or uri", async () => {
    let body: any = null;
    (globalThis as any).fetch = async (_u: unknown, req: any) => ((body = JSON.parse(req.body)), new Response(JSON.stringify(TEXT_INTERACTION), { status: 200 }));
    await new GoogleInteractionsProvider().generate(
      "m",
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "image", image: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mimeType: "image/png", resolution: "ultra_high" },
              { type: "video", video: "https://www.youtube.com/watch?v=9hE5-98ZeCg", resolution: "low" },
              { type: "image", image: "https://example.com/plain.png" },
            ],
          },
        ],
      },
      { apiKey: "k" }
    );
    expect(body.input.map((b: any) => b.resolution)).toEqual(["ultra_high", "low", undefined]);
    expect(body.input[1]).toEqual({ type: "video", uri: "https://www.youtube.com/watch?v=9hE5-98ZeCg", resolution: "low" });
  });
});

describe("Google inline size checks (implemented, not wired in yet)", () => {
  const MB = 1024 * 1024;
  // 4 base64 characters decode to 3 bytes, so this is exactly n MB (n divisible by 3 only matters for padding: none here).
  const b64 = (mb: number) => "A".repeat((mb * MB * 4) / 3);

  it("accepts inline media under the limits and counts decoded bytes, not base64 length", async () => {
    const { assertGoogleInlineSizes } = await import("../src/providers/google.ts");
    const big = b64(48);
    expect(() =>
      assertGoogleInlineSizes([{ type: "user_input", content: [{ type: "document", mime_type: "application/pdf", data: big }] }], "gemini-3.5-flash")
    ).not.toThrow(); // 48 MB decoded, though its base64 text is 64 MB
  });

  it("rejects a PDF over 50 MB, even when the request total is fine", async () => {
    const { assertGoogleInlineSizes } = await import("../src/providers/google.ts");
    expect(() =>
      assertGoogleInlineSizes([{ type: "document", mime_type: "application/pdf", data: b64(51) }], "gemini-3.5-flash")
    ).toThrow(/PDF of 51\.0 MB.*Files API/);
    expect(() => assertGoogleInlineSizes([{ type: "image", mime_type: "image/png", data: b64(51) }], "gemini-3.5-flash")).not.toThrow();
  });

  it("rejects a request whose inline media adds up to more than 100 MB, including blocks nested in steps", async () => {
    const { assertGoogleInlineSizes } = await import("../src/providers/google.ts");
    const half = b64(51); // one string shared by both blocks
    const input = [
      { type: "user_input", content: [{ type: "image", mime_type: "image/png", data: half }] },
      { type: "function_result", name: "t", call_id: "c", result: [{ type: "image", mime_type: "image/png", data: half }] },
    ];
    expect(() => assertGoogleInlineSizes(input, "gemini-3.5-flash")).toThrow(/102\.0 MB.*100\.0 MB/);
    expect(() => assertGoogleInlineSizes(input.slice(0, 1), "gemini-3.5-flash")).not.toThrow();
  });

  it("ignores uri blocks and plain text", async () => {
    const { assertGoogleInlineSizes } = await import("../src/providers/google.ts");
    expect(() =>
      assertGoogleInlineSizes([{ type: "user_input", content: [{ type: "text", text: "x".repeat(1000) }, { type: "video", uri: "gs://b/v.mp4" }] }], "m")
    ).not.toThrow();
  });
});

describe("a Google stream cut before interaction.completed", () => {
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    clearInteractionChains();
    clearSessionRouting();
  });

  // An SSE body from [event, data] pairs.
  const sse = (events: Array<[string, Record<string, unknown>]>) =>
    events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify({ ...data, event_type: event })}\n\n`).join("");
  const USAGE = { total_tokens: 5, total_input_tokens: 3, total_output_tokens: 2 };
  // A text step that ended (its step.stop carries the running usage), then a call that opens with `{}`.
  const textThenCall: Array<[string, Record<string, unknown>]> = [
    ["interaction.created", { interaction: { id: "v1_cut" } }],
    ["step.start", { index: 0, step: { type: "model_output", content: [{ type: "text", text: "Let me check" }] } }],
    ["step.stop", { index: 0, usage: USAGE }],
    ["step.start", { index: 1, step: { type: "function_call", id: "call_w", name: "get_weather", arguments: {} } }],
  ];
  const cutArgs: [string, Record<string, unknown>] = [
    "step.delta",
    { index: 1, delta: { type: "arguments_delta", arguments: '{"city":"Par' } },
  ];
  const fullArgs: [string, Record<string, unknown>] = [
    "step.delta",
    { index: 1, delta: { type: "arguments_delta", arguments: '{"city":"Paris"}' } },
  ];
  const completed = (status: string): [string, Record<string, unknown>] => [
    "interaction.completed",
    { interaction: { id: "v1_cut", status, usage: USAGE } },
  ];
  const answer = (body: string) =>
    new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  // The final response of one provider-level stream turn over `body`, or the error it failed with.
  const streamTurn = async (body: string): Promise<any> => {
    (globalThis as any).fetch = async () => answer(body);
    return new GoogleInteractionsProvider()
      .stream("m", { messages: [{ role: "user", content: "Q" }] }, { apiKey: "k" })
      .result()
      .catch((e: unknown) => e);
  };

  it("fails a call cut mid-JSON as a retryable incomplete_stream, even after a step that sent usage", async () => {
    const err = await streamTurn(sse([...textThenCall, cutArgs]));
    expect(err).toBeInstanceOf(Error);
    expect([err.code, err.retryable]).toEqual(["incomplete_stream", true]);
  });

  it("fails a call that opened with {} and never stopped; with its step.stop the call is complete", async () => {
    const cut = await streamTurn(sse(textThenCall));
    expect([cut.code, cut.retryable]).toEqual(["incomplete_stream", true]);
    const whole = await streamTurn(sse([...textThenCall, fullArgs, ["step.stop", { index: 1 }]]));
    expect(whole.toolCalls.map((c: any) => [c.name, c.arguments])).toEqual([["get_weather", { city: "Paris" }]]);
    expect(whole.finishReason).toBe("tool_calls");
  });

  it("an output limit that cut a call says `length`, never runs it, and replays its step as {}", async () => {
    const final = await streamTurn(sse([...textThenCall, cutArgs, ["step.stop", { index: 1 }], completed("incomplete")]));
    expect(final.finishReason).toBe("length");
    expect(final.toolCalls[0].arguments).toHaveProperty("__truncated_raw");
    const step = final.providerSteps.steps.find((s: any) => s.type === "function_call");
    expect(step.arguments).toEqual({});
  });

  it("an agent stream fails with a retryable error after one request, and the cut call never runs", async () => {
    const { Agent, tool } = await import("../src/index.ts");
    const { z } = await import("zod");
    const seen: unknown[] = [];
    const getWeather = tool({
      name: "get_weather",
      description: "d",
      input: z.object({ city: z.string() }),
      execute: (args) => {
        seen.push(args);
        return "21C";
      },
    });
    let n = 0;
    const fetch = (async () => {
      n++;
      return answer(sse([...textThenCall, cutArgs]));
    }) as unknown as typeof globalThis.fetch;
    const agent = new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", fetch, tools: [getWeather], maxTurns: 2 });
    const err = (await agent
      .stream("Weather in Paris?")
      .result()
      .catch((e: unknown) => e)) as any;
    expect([err.code, err.retryable]).toEqual(["incomplete_stream", true]);
    expect([n, seen.length]).toEqual([1, 0]); // the model was never told a cut call ran
  });

  it("a cut text answer is kept but saves no chain, so the next turn resends the history", async () => {
    const { Agent } = await import("../src/index.ts");
    const turn = (id: string, words: string, end: boolean): string =>
      sse([
        ["interaction.created", { interaction: { id } }],
        ["step.start", { index: 0, step: { type: "model_output", content: [{ type: "text", text: words }] } }],
        ["step.stop", { index: 0, usage: USAGE }],
        ...(end ? [["interaction.completed", { interaction: { id, status: "completed", usage: USAGE } }] as [string, Record<string, unknown>]] : []),
      ]);
    const bodies = [turn("v1_a", "one", true), turn("v1_cut", "two, cut", false), turn("v1_c", "three", true)];
    const sent: any[] = [];
    const fetch = (async (_u: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return answer(bodies[sent.length - 1]!);
    }) as unknown as typeof globalThis.fetch;
    const agent = new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", fetch, runRetries: 0 });
    await agent.stream("first").result();
    expect((await agent.stream("second").result()).text).toBe("two, cut");
    await agent.stream("third").result();
    expect(sent[1].previous_interaction_id).toBe("v1_a"); // a finished turn is continued
    expect(sent[2].previous_interaction_id).toBeUndefined(); // the cut one is not
    expect(JSON.stringify(sent[2].input)).toContain("two, cut"); // the whole history is sent instead
  });
});

describe("the chain pointer follows only a turn that worked", () => {
  const provider = new GoogleInteractionsProvider();
  const turn = (text: string) => ({
    messages: [
      { role: "user" as const, content: "first" },
      { role: "assistant" as const, content: "answer" },
      { role: "user" as const, content: text },
    ],
  });
  // Answers each request with the next reply and records what was sent.
  const serve = (...replies: Array<() => Response>) => {
    const bodies: Array<Record<string, unknown>> = [];
    let n = 0;
    (globalThis as any).fetch = async (_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return replies[Math.min(n++, replies.length - 1)]!();
    };
    return bodies;
  };
  const json = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200 });
  const options = (sessionId: string) => ({ apiKey: "k", sessionId });

  it("keeps the last good interaction when a reply comes back failed", async () => {
    const bodies = serve(
      json({ ...TEXT_INTERACTION, id: "v1_good" }),
      json({ id: "v1_failed", status: "failed", error: { message: "boom" } }),
      json(TEXT_INTERACTION)
    );
    await provider.generate("gemini-3.5-flash-lite", turn("one"), options("s-failed"));
    await expect(provider.generate("gemini-3.5-flash-lite", turn("two"), options("s-failed"))).rejects.toThrow("boom");
    await provider.generate("gemini-3.5-flash-lite", turn("two"), options("s-failed"));
    expect(bodies.map((b) => b.previous_interaction_id)).toEqual([undefined, "v1_good", "v1_good"]);
  });

  it("drops the chain at a switch from another provider, also when that turn's reply is cut", async () => {
    const cut = () =>
      new Response('event: interaction.created\ndata: {"event_type":"interaction.created","interaction":{"id":"v1_cut"}}\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    const bodies = serve(json({ ...TEXT_INTERACTION, id: "v1_before" }), cut, json(TEXT_INTERACTION));
    await provider.generate("gemini-3.5-flash-lite", turn("one"), options("s-switch"));
    noteProviderTurn("s-switch", "openai"); // another provider answered a turn Google never saw
    await expect(provider.stream("gemini-3.5-flash-lite", turn("two"), options("s-switch")).result()).rejects.toThrow();
    await provider.generate("gemini-3.5-flash-lite", turn("two"), options("s-switch"));
    expect(bodies[2]!.previous_interaction_id).toBeUndefined();
    expect(JSON.stringify(bodies[2]!.input)).toContain("first"); // the whole history again
  });

  it("converts plain-string tool messages, keeps assistant part order, and skips foreign thinking", async () => {
    const bodies = serve(json(TEXT_INTERACTION), json(TEXT_INTERACTION));
    const history = {
      messages: [
        { role: "user" as const, content: "check weather" },
        {
          role: "assistant" as const,
          thoughtSignatureProvider: "openai",
          content: [
            { type: "thinking" as const, thinking: "foreign thought", thoughtSignatureProvider: "openai" },
            { type: "text" as const, text: "Checking now." },
            { type: "tool_call" as const, id: "call_w1", name: "weather", arguments: { city: "Pune" } },
          ],
        },
        { role: "tool" as const, name: "weather", content: "sunny 28C" },
      ],
    };
    await provider.generate("gemini-3.5-flash-lite", history, options("s-str-tool-full"));
    const input = bodies[0]!.input as Array<Record<string, unknown>>;
    expect(input.map((s) => s.type)).toEqual(["user_input", "model_output", "function_call", "function_result"]);
    expect(input[3]).toEqual({
      type: "function_result",
      call_id: "call_w1",
      result: [{ type: "text", text: "sunny 28C" }],
    });

    // Also on a chained turn (`latestTurnInput`).
    await provider.generate("gemini-3.5-flash-lite", history, options("s-str-tool-full"));
    const chainedInput = bodies[1]!.input as Array<Record<string, unknown>>;
    expect(chainedInput).toEqual([
      {
        type: "function_result",
        call_id: "call_w1",
        result: [{ type: "text", text: "sunny 28C" }],
      },
    ]);
  });

  it("uses toolTurnFinishReason in non-streaming generate replies", async () => {
    serve(
      json({
        id: "v1_fc_done",
        status: "completed",
        steps: [{ type: "function_call", id: "c1", name: "lookup", arguments: { q: "x" } }],
        usage: { total_input_tokens: 1, total_output_tokens: 1 },
      }),
      json({
        id: "v1_fc_inc",
        status: "incomplete",
        steps: [{ type: "function_call", id: "c2", name: "lookup", arguments: { q: "x" } }],
        usage: { total_input_tokens: 1, total_output_tokens: 1 },
      })
    );
    const doneRes = await provider.generate("gemini-3.5-flash-lite", turn("one"), options("s-fc-done"));
    expect(doneRes.finishReason).toBe("tool_calls");
    const incRes = await provider.generate("gemini-3.5-flash-lite", turn("one"), options("s-fc-inc"));
    expect(incRes.finishReason).toBe("tool_calls");
  });

  it("separates distinct streamed thought steps with a newline delta", async () => {
    const sse =
      'event: step.start\ndata: {"event_type":"step.start","index":0,"step":{"type":"thought","summary":[{"type":"text","text":"First thought."}]}}\n\n' +
      'event: step.start\ndata: {"event_type":"step.start","index":1,"step":{"type":"thought","summary":[{"type":"text","text":"Second thought."}]}}\n\n' +
      'event: interaction.completed\ndata: {"event_type":"interaction.completed","interaction":{"id":"v1_th","status":"completed","usage":{"total_input_tokens":1,"total_output_tokens":1}}}\n\n';
    (globalThis as any).fetch = async () =>
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    const deltas: string[] = [];
    const s = provider.stream("gemini-3.5-flash-lite", turn("one"), options("s-th-sep"));
    s.on("thinking_delta", (ev) => deltas.push(ev.thinkingDelta ?? ""));
    const res = await s.result();
    expect(deltas.join("")).toBe("First thought.\nSecond thought.");
    expect(res.thinking).toBe("First thought.\nSecond thought.");
  });

  it("cancels the body on mid-stream error, preserves TimeoutError, and reseeds a 404 before start", async () => {
    // 1. Mid-stream error cancels the underlying ReadableStream.
    let cancelled = false;
    (globalThis as any).fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'event: error\ndata: {"event_type":"error","error":{"code":"internal","message":"boom"}}\n\n'
              )
            );
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    await expect(provider.stream("gemini-3.5-flash-lite", turn("one"), options("s-err-cancel")).result()).rejects.toThrow(
      "boom"
    );
    expect(cancelled).toBe(true);

    // 2. AbortSignal.timeout surfaces as TimeoutError.
    (globalThis as any).fetch = async (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    const timed = provider.stream("gemini-3.5-flash-lite", turn("one"), {
      ...options("s-timeout"),
      signal: AbortSignal.timeout(15),
    });
    await expect(timed.result()).rejects.toMatchObject({ name: "TimeoutError" });

    // 3. A 404 on a chained stream open (before any `start` event) clears the chain and retries once with full history.
    const bodies = serve(
      json({ ...TEXT_INTERACTION, id: "v1_old" }),
      () => new Response(JSON.stringify({ error: { code: "not_found", message: "missing" } }), { status: 404 }),
      () =>
        new Response(
          'event: interaction.completed\ndata: {"event_type":"interaction.completed","interaction":{"id":"v1_reseed","status":"completed","usage":{"total_input_tokens":1,"total_output_tokens":1}}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } }
        )
    );
    await provider.generate("gemini-3.5-flash-lite", turn("one"), options("s-reseed-stream"));
    const recovered = await provider
      .stream("gemini-3.5-flash-lite", turn("two"), options("s-reseed-stream"))
      .result();
    expect(recovered.responseId).toBe("v1_reseed");
    expect(bodies[1]!.previous_interaction_id).toBe("v1_old");
    expect(bodies[2]!.previous_interaction_id).toBeUndefined();
    expect(JSON.stringify(bodies[2]!.input)).toContain("first");
  });
});
