import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { Agent, tool } from "../src/index.ts";

// A reply that hit the output limit (or was refused) can end inside a tool call. Such a call must never run: its
// missing or half-written arguments are not what the model asked for.

const usage = { input_tokens: 3, output_tokens: 9, total_tokens: 12, prompt_tokens: 3, completion_tokens: 9 };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const sse = (events: unknown[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

// Runs one turn against `reply` and returns the arguments the tool ran with.
async function ranWith(model: string, reply: () => Response, stream: boolean): Promise<unknown[]> {
  const ran: unknown[] = [];
  const wipe = tool({
    description: "Deletes files; `keep` spares a folder.",
    input: z.object({ keep: z.string().optional() }),
    execute: async (args) => (ran.push(args), "done"),
  });
  const agent = new Agent({
    model,
    apiKey: "k",
    ...(model.startsWith("groq/") ? { baseUrl: "https://example.test/v1" } : {}),
    tools: { wipe },
    maxTurns: 1, // the call of the one reply runs, or does not
    runRetries: 0,
    retry: { maxRetries: 0 },
    fetch: (async () => reply()) as unknown as typeof fetch,
  });
  if (stream) await agent.stream("go").result();
  else await agent.run("go");
  return ran;
}

// --- one reply builder per wire: `args` is the argument text the call got before the reply ended ---

const CLAUDE = "anthropic/claude-sonnet-5-5";
const claudeStream = (stop: string, args: string, { closed = true, textAfter = false } = {}) => () =>
  sse([
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "m", content: [], usage } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "wipe", input: {} } },
    ...(args ? [{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args } }] : []),
    ...(closed ? [{ type: "content_block_stop", index: 0 }] : []),
    ...(textAfter
      ? [
          { type: "content_block_start", index: 1, content_block: { type: "text", text: "Now the" } },
          { type: "content_block_stop", index: 1 },
        ]
      : []),
    { type: "message_delta", delta: { stop_reason: stop }, usage },
    { type: "message_stop" },
  ]);
const claudeWhole = (stop: string, input: unknown, textAfter = false) => () =>
  json({
    id: "m",
    type: "message",
    role: "assistant",
    model: "m",
    content: [{ type: "tool_use", id: "toolu_1", name: "wipe", input }, ...(textAfter ? [{ type: "text", text: "Now the" }] : [])],
    stop_reason: stop,
    usage,
  });

const openaiItem = (args: string) => ({ type: "function_call", id: "fc_1", call_id: "call_1", name: "wipe", arguments: args });
const openaiReply = (cut: boolean, args: string) => ({
  id: "r",
  status: cut ? "incomplete" : "completed",
  ...(cut ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
  output: [openaiItem(args)],
  usage,
});
const openaiStream = (cut: boolean, args: string) => () =>
  sse([
    { type: "response.output_item.added", output_index: 0, item: openaiItem(args) },
    { type: cut ? "response.incomplete" : "response.completed", response: openaiReply(cut, args) },
  ]);

const googleStream = (status: string, closed: boolean) => () =>
  sse([
    { event_type: "interaction.created", interaction: { id: "v1" } },
    { event_type: "step.start", index: 0, step: { type: "function_call", id: "c1", name: "wipe", arguments: {} } },
    ...(closed ? [{ event_type: "step.stop", index: 0 }] : []),
    { event_type: "interaction.completed", interaction: { id: "v1", status, usage } },
  ]);
const googleWhole = (status: string) => () => json({ id: "v1", status, steps: [{ type: "function_call", id: "c1", name: "wipe" }], usage });

const chatCall = (args: string) => [{ index: 0, id: "call_1", type: "function", function: { name: "wipe", arguments: args } }];
const chatStream = (finish: string, args: string) => () => sse([{ id: "r", choices: [{ delta: { tool_calls: chatCall(args) }, finish_reason: finish }], usage }]);
const chatWhole = (finish: string, args: string) => () =>
  json({ id: "r", choices: [{ finish_reason: finish, message: { role: "assistant", content: null, tool_calls: chatCall(args) } }], usage });

describe("a tool call of a cut-off reply", () => {
  const cut: Array<[string, string, () => Response, boolean]> = [
    ["Claude stream, no arguments yet", CLAUDE, claudeStream("max_tokens", ""), true],
    ["Claude stream, block never closed", CLAUDE, claudeStream("max_tokens", "", { closed: false }), true],
    ["Claude stream, refused", CLAUDE, claudeStream("refusal", ""), true],
    ["Claude stream, context window full", CLAUDE, claudeStream("model_context_window_exceeded", ""), true],
    ["Claude, output limit", CLAUDE, claudeWhole("max_tokens", {}), false],
    ["Claude, context window full", CLAUDE, claudeWhole("model_context_window_exceeded", { keep: "ph" }), false],
    ["Claude, refused", CLAUDE, claudeWhole("refusal", {}), false],
    ["OpenAI stream", "openai/gpt-5.5", openaiStream(true, ""), true],
    ["OpenAI", "openai/gpt-5.5", () => json(openaiReply(true, "")), false],
    ["Google stream, step never stopped", "google/gemini-3.5-flash-lite", googleStream("incomplete", false), true],
    ["Google, no arguments", "google/gemini-3.5-flash-lite", googleWhole("incomplete"), false],
    ["Chat Completions stream", "groq/test-model", chatStream("length", ""), true],
    ["Chat Completions stream, filtered", "groq/test-model", chatStream("content_filter", ""), true],
    ["Chat Completions", "groq/test-model", chatWhole("length", ""), false],
    ["OpenRouter stream", "openrouter/acme/model", chatStream("length", ""), true],
  ];
  for (const [name, model, reply, stream] of cut)
    it(`does not run without its arguments: ${name}`, async () => {
      expect(await ranWith(model, reply, stream)).toEqual([]);
    });

  // The guard must not reach calls that are complete: no arguments is a real call, and so is one finished before the cut.
  const complete: Array<[string, string, () => Response, boolean, unknown]> = [
    ["Claude stream, normal stop", CLAUDE, claudeStream("tool_use", ""), true, {}],
    ["Claude stream, finished before later text", CLAUDE, claudeStream("max_tokens", "", { textAfter: true }), true, {}],
    ["Claude, finished before later text", CLAUDE, claudeWhole("max_tokens", { keep: "photos" }, true), false, { keep: "photos" }],
    ["Claude stream, arguments complete", CLAUDE, claudeStream("max_tokens", '{"keep":"photos"}'), true, { keep: "photos" }],
    ["OpenAI stream, normal stop", "openai/gpt-5.5", openaiStream(false, ""), true, {}],
    ["OpenAI, cut after complete arguments", "openai/gpt-5.5", () => json(openaiReply(true, "{}")), false, {}],
    ["Google stream, step stopped", "google/gemini-3.5-flash-lite", googleStream("incomplete", true), true, {}],
    ["Google, normal stop", "google/gemini-3.5-flash-lite", googleWhole("requires_action"), false, {}],
    ["Chat Completions stream, normal stop", "groq/test-model", chatStream("tool_calls", ""), true, {}],
    ["Chat Completions, cut after complete arguments", "groq/test-model", chatWhole("length", "{}"), false, {}],
  ];
  for (const [name, model, reply, stream, args] of complete)
    it(`still runs: ${name}`, async () => {
      expect(await ranWith(model, reply, stream)).toEqual([args]);
    });
});
