import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { Agent, tool, type AgentConfig } from "../src/index.ts";
import { AnthropicMessagesProvider } from "../src/providers/anthropic.ts";
import { OpenAIResponsesProvider } from "../src/providers/openai.ts";
import type { ProviderContext, ProviderSteps } from "../src/types/message.ts";
import { API_KEY, MODEL, anthropicApi, jsonReply, messageObject, thinkingBlock } from "./anthropic-fixtures.ts";

// Stored reasoning goes back to the model in later turns and runs, and only where the provider accepts it.

const look = tool({ name: "look", description: "Looks.", input: z.object({}), execute: () => "seen" });
const call = { type: "tool_use", id: "toolu_01look", name: "look", input: {} };
const types = (body: any): string[] => body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content.map((b: any) => b.type) : []));
const thoughts = (body: any) => types(body).filter((t) => t === "thinking").length;
const turn = (text: string, thought: string) => jsonReply(messageObject({ content: [thinkingBlock(thought), { type: "text", text }] }));
const toolTurn = (thought: string) => jsonReply(messageObject({ content: [thinkingBlock(thought), call], stop_reason: "tool_use" }));
const claude = (api: { fn: typeof fetch }, extra: Partial<AgentConfig> = {}) =>
  new Agent({ model: "anthropic/" + MODEL, apiKey: API_KEY, fetch: api.fn, thinking: "medium", tools: [look], ...extra });

describe("Claude gets its earlier thinking back", () => {
  it("in the next run, so the cached history does not change", async () => {
    const api = anthropicApi([turn("one", "first"), turn("two", "second"), turn("three", "third")]);
    const agent = claude(api);
    await agent.run("a");
    await agent.run("b");
    await agent.stream("c").result();
    expect(api.calls.map((c) => thoughts(c.body))).toEqual([0, 1, 2]);
    expect(api.calls[2]!.body.messages.slice(0, 2)).toEqual(api.calls[1]!.body.messages.slice(0, 2));
  });

  it("after a steer arrives in the middle of a tool loop", async () => {
    let agent: Agent;
    const steering = tool({ name: "look", description: "Looks.", input: z.object({}), execute: () => (agent.steer("also this"), "seen") });
    const api = anthropicApi([toolTurn("plan"), turn("done", "after")]);
    agent = claude(api, { tools: [steering] });
    await agent.run("a");
    expect(JSON.stringify(api.calls[1]!.body.messages)).toContain("also this");
    expect(thoughts(api.calls[1]!.body)).toBe(1);
  });

  it("after a restart on the saved session", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "aa-reason-"));
    const api = anthropicApi([turn("one", "first"), turn("two", "second")]);
    const saved = () => claude(api, { home, sessionId: "r1", persist: {} });
    const first = saved();
    await first.run("a");
    await first.close();
    const second = saved();
    await second.run("b");
    await second.close();
    expect(thoughts(api.calls[1]!.body)).toBe(1);
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe("Claude's earlier thinking is left out once something before it changed", () => {
  const provider = new AnthropicMessagesProvider();
  const tools = [{ name: "look", description: "Looks.", parameters: { type: "object", properties: {} } }];
  // One real turn, then the request that follows it, with a part of the past changed.
  const next = async (change: (context: ProviderContext) => ProviderContext, sent = tools) => {
    const api = anthropicApi([turn("one", "first"), turn("two", "second")]);
    const options = { apiKey: API_KEY, fetch: api.fn, thinking: { level: "medium" as const } };
    const context: ProviderContext = { systemPrompt: "Be brief.", messages: [{ role: "user", content: "a" }] };
    const reply = await provider.generate(MODEL, context, { ...options, tools });
    const followUp: ProviderContext = {
      ...context,
      messages: [
        ...context.messages,
        { role: "assistant", content: [{ type: "text", text: reply.text }], providerSteps: reply.providerSteps },
        { role: "user", content: "b" },
      ],
    };
    await provider.generate(MODEL, change(followUp), { ...options, tools: sent });
    return api.calls[1]!.body;
  };
  const edit = (context: ProviderContext, index: number, patch: object): ProviderContext => ({
    ...context,
    messages: context.messages.map((m, i) => (i === index ? { ...m, ...patch } : m)),
  });

  it("keeps it while nothing changed", async () => {
    expect(thoughts(await next((c) => c))).toBe(1);
  });

  it("drops it for another system prompt, other tools or an edited earlier message", async () => {
    expect(thoughts(await next((c) => ({ ...c, systemPrompt: "Be long." })))).toBe(0);
    expect(thoughts(await next((c) => c, [{ ...tools[0]!, description: "Looks harder." }]))).toBe(0);
    expect(thoughts(await next((c) => edit(c, 0, { content: "a, trimmed" })))).toBe(0);
  });

  it("sends an edited answer as edited, never the stored blocks", async () => {
    const body = await next((c) => edit(c, 1, { content: [{ type: "text", text: "[removed]" }] }));
    expect(thoughts(body)).toBe(0);
    expect(body.messages[1].content).toEqual([{ type: "text", text: "[removed]" }]);
  });
});

describe("OpenAI gets its earlier reasoning back", () => {
  const provider = new OpenAIResponsesProvider();
  const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "sealed" };
  const said = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "one" }] };
  const items = async (steps: unknown[], answer = "one") => {
    let sent: any;
    const fetch = (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return Response.json({ id: "resp_2", status: "completed", output: [said] });
    }) as unknown as typeof globalThis.fetch;
    const providerSteps: ProviderSteps = { provider: "openai", steps };
    await provider.generate(
      "gpt-6-terra",
      {
        messages: [
          { role: "user", content: "a" },
          { role: "assistant", content: [{ type: "text", text: answer }], providerSteps },
          { role: "user", content: "b" },
        ],
      },
      { apiKey: "k", fetch }
    );
    return sent.input as Array<{ type: string }>;
  };

  it("in a later turn, items as received", async () => {
    expect((await items([reasoning, said])).slice(1, 3)).toEqual([reasoning, said] as never);
  });

  it("but not what a stateless request cannot take, nor an answer that was edited", async () => {
    const { encrypted_content: _sealed, ...open } = reasoning;
    for (const sent of [await items([open, said]), await items([reasoning]), await items([reasoning, said], "[removed]")])
      expect(sent.map((i) => i.type)).toEqual(["message", "message", "message"]);
  });
});
