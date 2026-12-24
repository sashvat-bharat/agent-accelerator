import { describe, expect, it } from "bun:test";
import { Agent, ValidationError } from "../src/index.ts";
import { AnthropicMessagesProvider } from "../src/providers/anthropic.ts";
import { OpenAIResponsesProvider } from "../src/providers/openai.ts";
import { registerModel } from "../src/models/catalog.ts";
import type { Message } from "../src/types/message.ts";

// Media a model cannot read is refused only in the new input. What an earlier model already saw becomes a note.

const image = { type: "image" as const, image: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png" };
const video = { type: "video" as const, video: "data:video/mp4;base64,AAAA", mimeType: "video/mp4" };
const past = (...parts: unknown[]): Message[] => [
  { role: "user", content: [{ type: "text", text: "look at this" }, ...parts] as never },
  { role: "assistant", content: [{ type: "text", text: "seen" }] },
];
const note = (kind: string) => `[A ${kind} was here. This model cannot read it, so it was left out.]`;

registerModel({
  id: "acme-text",
  provider: "groq",
  name: "acme-text",
  contextWindow: 1000,
  maxOutputTokens: 100,
  capabilities: {},
  modalities: { input: ["text"], output: ["text"] },
});

describe("media in earlier turns, on a model that cannot read it", () => {
  const textOnly = (sent: any[]) =>
    new Agent({
      model: "groq/acme-text",
      apiKey: "k",
      baseUrl: "http://localhost:1/v1",
      runRetries: 0,
      fetch: (async (_url: string, init: RequestInit) => {
        sent.push(JSON.parse(String(init.body)));
        return Response.json({ id: "1", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
      }) as unknown as typeof fetch,
    });

  it("is replaced by a note, and the conversation goes on", async () => {
    const sent: any[] = [];
    const agent = textOnly(sent);
    agent.context.messages = past(image, video, { type: "file", file: "data:application/pdf;base64,JVBERg==", mimeType: "application/pdf" });
    await agent.run("and now?");
    await agent.stream("and then?").result();
    const first = JSON.stringify(sent[0].messages);
    for (const kind of ["image", "video", "pdf"]) expect(first).toContain(note(kind));
    expect(first).not.toContain("base64");
    expect(agent.context.messages[0]!.content).toHaveLength(4); // the history itself keeps the media
  });

  it("covers what a tool returned earlier", async () => {
    const sent: any[] = [];
    const agent = textOnly(sent);
    agent.context.messages = [
      { role: "user", content: "shoot" },
      { role: "assistant", content: [{ type: "tool_call", id: "c1", name: "shot", arguments: {} }] },
      { role: "tool", name: "shot", content: [{ type: "tool_result", id: "c1", name: "shot", result: "taken", parts: [image] }] as never },
      { role: "assistant", content: [{ type: "text", text: "there" }] },
    ];
    await agent.run("describe it");
    expect(JSON.stringify(sent[0].messages)).not.toContain("base64");
  });

  it("is still refused in the new prompt", async () => {
    const sent: any[] = [];
    await expect(textOnly(sent).run([image])).rejects.toThrow(ValidationError);
    expect(sent).toEqual([]);
  });

  for (const [name, provider, model, reply] of [
    ["OpenAI", new OpenAIResponsesProvider(), "gpt-5.5", { id: "r", status: "completed", output: [] }],
    ["Claude", new AnthropicMessagesProvider(), "claude-opus-5-5", { id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: {} }],
  ] as const) {
    it(`is replaced for ${name} too`, async () => {
      let body = "";
      const fetch = (async (_url: string, init: RequestInit) => {
        body = String(init.body);
        return Response.json(reply);
      }) as unknown as typeof globalThis.fetch;
      await provider.generate(model, { messages: [...past(video), { role: "user", content: "and now?" }] }, { apiKey: "k", fetch });
      expect(body).toContain(note("video"));
      expect(body).not.toContain("base64");
    });
  }
});
