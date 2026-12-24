import { describe, expect, it } from "bun:test";
import { Agent, ValidationError, type AgentConfig } from "../src/index.ts";

// An input the SDK refuses before any request is not left in the history, where it would fail every later run.

const video = [{ type: "video" as const, video: new Uint8Array([1, 2, 3]), mimeType: "video/mp4" }];
const answer = { id: "1", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] };
const make = (sent: any[], extra: Partial<AgentConfig> = {}) =>
  new Agent({
    model: "groq/llama-3.3-70b-versatile",
    apiKey: "k",
    baseUrl: "http://localhost:1/v1",
    runRetries: 0,
    fetch: (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return Response.json(answer);
    }) as unknown as typeof fetch,
    ...extra,
  });
const said = (body: any) => body.messages.filter((m: any) => m.role === "user").map((m: any) => m.content);

describe("a prompt the SDK refuses", () => {
  for (const mode of ["run", "stream"] as const) {
    it(`leaves the conversation usable after ${mode}()`, async () => {
      const sent: any[] = [];
      const agent = make(sent);
      const send = (prompt: Parameters<Agent["run"]>[0]) => (mode === "run" ? agent.run(prompt) : agent.stream(prompt).result());
      await expect(send(video)).rejects.toThrow(ValidationError);
      expect(agent.context.messages).toEqual([]);
      await agent.run("hello");
      expect(said(sent.at(-1))).toEqual(["hello"]);
    });
  }

  it('stays in the history with onFailure "keep"', async () => {
    const agent = make([], { onFailure: "keep" });
    await expect(agent.run(video)).rejects.toThrow(ValidationError);
    expect(agent.context.messages.map((m) => m.role)).toEqual(["user"]);
  });
});
