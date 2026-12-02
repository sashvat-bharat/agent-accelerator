import { describe, expect, test } from "bun:test";
import { Agent, getProvider } from "../src/index.ts";
import { AgentContext } from "../src/agent/context.ts";
import { ensureToolPairing, unfinishedToolCalls } from "../src/agent/loop.ts";
import { DEFAULT_PROMPTS } from "../src/prompts/prompts.ts";
import { jsonAnswer, recordingFetch } from "./helpers.ts";

// A history imported or written by hand can hold messages whose content is a plain string instead of parts. The two
// Chat Completions adapters must rebuild it exactly: no extra turn, no lost tool answer.

const ADAPTERS = [
  { name: "OpenRouter", provider: "openrouter", id: "acme/chat-model", extra: { apiKey: "k" } },
  { name: "OpenAI-compatible", provider: "acme-plain", id: "m", extra: { apiKey: "k", baseUrl: "https://plain.example/v1" } },
] as const;

// A whole Chat Completions reply, sent as JSON.
const reply = jsonAnswer({
  id: "c",
  choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

// A history where a tool's answer is a plain string, as an imported conversation may hold it (a new copy each time: a run adds to it).
const toolHistory = (): unknown[] => [
  { role: "user", content: "what are they?" },
  {
    role: "assistant",
    content: [
      { type: "tool_call", id: "call_one", name: "lookup", arguments: { n: 1 } },
      { type: "tool_call", id: "call_two", name: "lookup", arguments: { n: 2 } },
    ],
  },
  { role: "tool", name: "lookup", content: "forty-two" },
  { role: "tool", name: "lookup", content: "seven" },
];

// Runs `prompt` on an agent whose history is `history` and returns the `messages` the adapter sent.
async function sent(adapter: (typeof ADAPTERS)[number], history: unknown[], prompt: string): Promise<Array<Record<string, unknown>>> {
  const net = recordingFetch(reply);
  const agent = new Agent({ model: `${adapter.provider}/${adapter.id}`, ...adapter.extra, fetch: net.fn, runRetries: 0, maxTurns: 1 });
  agent.context.messages = history as never;
  await agent.run(prompt);
  return net.calls[0]?.body.messages;
}

for (const adapter of ADAPTERS) {
  describe(adapter.name, () => {
    test("an assistant reply written as a string after a tool result is followed by the next user message directly, with no bridge turn", async () => {
      const history = [
        { role: "user", content: "first" },
        { role: "assistant", content: [{ type: "tool_call", id: "call_a", name: "lookup", arguments: {} }] },
        { role: "tool", name: "lookup", content: [{ type: "tool_result", id: "call_a", name: "lookup", result: "42" }] },
        { role: "assistant", content: "it is 42" },
      ];
      const messages = await sent(adapter, history, "second");
      expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "user"]);
      expect(messages[3]?.content).toBe("it is 42");
      expect(messages.some((m) => m.content === DEFAULT_PROMPTS.toolBridge)).toBe(false);
    });

    test("through an Agent, tool answers written as strings are kept as their calls' results, not replaced by 'interrupted'", async () => {
      const messages = await sent(adapter, toolHistory(), "thanks");
      const tools = messages.filter((m) => m.role === "tool");
      expect(tools.map((m) => [m.tool_call_id, m.content])).toEqual([
        ["call_one", "forty-two"],
        ["call_two", "seven"],
      ]);
    });

    test("called directly, the adapter sends string tool messages paired with their calls in order", async () => {
      const net = recordingFetch(reply);
      await getProvider(adapter.provider).generate(adapter.id, { messages: toolHistory() as never }, { ...adapter.extra, fetch: net.fn });
      const messages = net.calls[0]?.body.messages as Array<Record<string, unknown>>;
      expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool"]);
      expect(messages.slice(2).map((m) => [m.tool_call_id, m.content, m.name])).toEqual([
        ["call_one", "forty-two", "lookup"],
        ["call_two", "seven", "lookup"],
      ]);
    });
  });
}

describe("the pairing repair before each request", () => {
  // A context whose last assistant turn calls `calls` (id, tool name), followed by `answers` tool messages.
  function history(calls: Array<[string, string]>, answers: Array<Record<string, unknown>>): AgentContext {
    const ctx = new AgentContext("s");
    const toolCalls = calls.map(([id, name]) => ({ type: "tool_call", id, name, arguments: {} }));
    ctx.messages.push({ role: "user", content: "go" }, { role: "assistant", content: toolCalls } as never, ...(answers as never[]));
    return ctx;
  }

  test("plain-string answers pair with the calls of their tool in order; an unnamed one answers any call", () => {
    const ctx = history(
      [
        ["a1", "add"],
        ["s1", "search"],
        ["a2", "add"],
      ],
      [
        { role: "tool", name: "add", content: "3" },
        { role: "tool", content: "found it" },
        { role: "tool", name: "add", content: "7" },
      ]
    );
    expect(unfinishedToolCalls(ctx.messages)).toEqual([]);
    ensureToolPairing(ctx);
    const results = ctx.messages.slice(2).map((m) => (m.content as Array<{ id: string; result: unknown; isError?: boolean }>)[0]);
    expect(results.map((r) => [r?.id, r?.result, r?.isError])).toEqual([
      ["a1", "3", undefined],
      ["s1", "found it", undefined],
      ["a2", "7", undefined],
    ]);
  });

  test("a call left without an answer is still closed as interrupted, and a leftover answer is dropped", () => {
    const ctx = history([["a1", "add"], ["a2", "add"]], [{ role: "tool", name: "add", content: "3" }, { role: "tool", name: "other", content: "stray" }]);
    expect(unfinishedToolCalls(ctx.messages).map((c) => c.id)).toEqual(["a2"]);
    ensureToolPairing(ctx);
    const results = ctx.messages.slice(2).map((m) => (m.content as Array<{ id: string; result: unknown; isError?: boolean }>)[0]);
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ id: "a1", result: "3" });
    expect(results[1]).toMatchObject({ id: "a2", isError: true });
  });
});
