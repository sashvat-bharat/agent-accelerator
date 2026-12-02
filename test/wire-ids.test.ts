import { describe, expect, test } from "bun:test";
import { getProvider } from "../src/providers/registry.ts";
import { wireSafeId } from "../src/providers/shared.ts";
import type { ProviderContext } from "../src/types/message.ts";
import { recordingFetch } from "./helpers.ts";

// Tool-call ids are made safe for each wire. Two different ids must never become one there, or a result would answer
// the wrong call (or the provider refuses two calls with one id).

const refused = () => new Response(JSON.stringify({ error: { message: "stop here", type: "invalid_request_error" } }), { status: 400 });

describe("wireSafeId", () => {
  test("a valid id is sent as it is", () => {
    expect(wireSafeId("call_abc-123", 64, "x")).toBe("call_abc-123");
    expect(wireSafeId("toolu_", 64, "x")).toBe("toolu_"); // a trailing _ is fine where the wire allows it
  });

  test("ids that differ only by a trailing _ stay apart, and none ends in _ when the wire refuses it", () => {
    const opts = { noTrailingUnderscore: true };
    const plain = wireSafeId("call_1", 64, "fc_unknown", opts);
    const under = wireSafeId("call_1_", 64, "fc_unknown", opts);
    const unders = wireSafeId("call_1__", 64, "fc_unknown", opts);
    expect(plain).toBe("call_1");
    expect(new Set([plain, under, unders]).size).toBe(3);
    for (const id of [under, unders]) expect(id).toMatch(/^call_1_[0-9a-f]{8}$/);
  });

  test("ids that differ only by a character the wire refuses stay apart", () => {
    const ids = ["a.b", "a_b", "a:b", "a b"].map((id) => wireSafeId(id, 40, "call_unknown"));
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9_-]{1,40}$/);
  });

  test("long ids that share their start stay apart within the limit; the same id always gives the same result", () => {
    const a = wireSafeId(`${"c".repeat(70)}a`, 64, "x");
    const b = wireSafeId(`${"c".repeat(70)}b`, 64, "x");
    expect(a).not.toBe(b);
    expect([a.length, b.length]).toEqual([64, 64]);
    expect(wireSafeId(`${"c".repeat(70)}a`, 64, "x")).toBe(a);
  });

  test("an empty id is the fallback; one with no usable character keeps the fallback as its readable part", () => {
    expect(wireSafeId("", 64, "fc_unknown")).toBe("fc_unknown");
    expect(wireSafeId("...", 64, "fc_unknown", { noTrailingUnderscore: true })).toMatch(/^fc_unknown_[0-9a-f]{8}$/);
  });
});

// A history with two calls of one tool whose ids are `first` and `second`, each answered.
const twoCalls = (first: string, second: string): ProviderContext => ({
  messages: [
    { role: "user", content: "go" },
    {
      role: "assistant",
      content: [
        { type: "tool_call", id: first, name: "look", arguments: { n: 1 } },
        { type: "tool_call", id: second, name: "look", arguments: { n: 2 } },
      ],
    },
    {
      role: "tool",
      content: [
        { type: "tool_result", id: first, name: "look", result: "one" },
        { type: "tool_result", id: second, name: "look", result: "two" },
      ],
    },
  ],
});

// The request body an adapter sent for this history (the reply refuses it: only the request matters).
async function sentBody(provider: string, model: string, context: ProviderContext, extra: Record<string, unknown> = {}): Promise<any> {
  const net = recordingFetch(refused);
  await getProvider(provider)
    .generate(model, context, { apiKey: "k", fetch: net.fn, ...extra } as never)
    .catch(() => undefined);
  return net.calls[0]?.body;
}

describe("in the history each wire gets, two ids never merge and each result answers its own call", () => {
  test("OpenAI Responses: `call_1` and `call_1_`", async () => {
    const body = await sentBody("openai", "gpt-5.5", twoCalls("call_1", "call_1_"));
    const calls = body.input.filter((i: { type: string }) => i.type === "function_call");
    const outputs = body.input.filter((i: { type: string }) => i.type === "function_call_output");
    expect(new Set(calls.map((c: { call_id: string }) => c.call_id)).size).toBe(2);
    expect(outputs.map((o: { call_id: string; output: string }) => [o.call_id, o.output])).toEqual([
      [calls[0].call_id, "one"],
      [calls[1].call_id, "two"],
    ]);
    for (const c of calls) expect(c.call_id).not.toMatch(/_$/);
  });

  test("Anthropic: `a.b` and `a_b`", async () => {
    const body = await sentBody("anthropic", "claude-sonnet-5-5", twoCalls("a.b", "a_b"));
    const uses = body.messages[1].content.map((b: { id: string }) => b.id);
    const results = body.messages[2].content.map((b: { tool_use_id: string }) => b.tool_use_id);
    expect(new Set(uses).size).toBe(2);
    expect(results).toEqual(uses);
    expect(uses[1]).toBe("a_b");
  });

  test("Chat Completions (OpenRouter and OpenAI-compatible): `x.y` and `x_y`", async () => {
    for (const [provider, model, extra] of [
      ["openrouter", "acme/chat", {}],
      ["acme-ids", "m", { baseUrl: "https://ids.example/v1" }],
    ] as const) {
      const body = await sentBody(provider, model, twoCalls("x.y", "x_y"), extra);
      const ids = body.messages[1].tool_calls.map((c: { id: string }) => c.id);
      const answered = body.messages.slice(2).map((m: { tool_call_id: string }) => m.tool_call_id);
      expect(new Set(ids).size).toBe(2);
      expect(answered).toEqual(ids);
      expect(ids[1]).toBe("x_y");
    }
  });
});
