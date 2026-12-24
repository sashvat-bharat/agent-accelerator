import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { Agent, tool, type AgentConfig } from "../src/index.ts";

// Google's server-side chain may only end on a turn the history holds: else the next request repeats what it already answered.

const usage = (total: number) => ({ total_tokens: total, total_input_tokens: total - 1, total_output_tokens: 1 });
const interaction = (id: string, steps: unknown[], status = "completed", total = 5) => ({ id, status, steps, usage: usage(total) });
const toolCall = interaction("v1_call", [{ type: "function_call", id: "call_1", name: "look", arguments: {} }], "requires_action");
const answer = interaction("v1_answer", [{ type: "model_output", content: [{ type: "text", text: "done" }] }]);
const event = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ ...data, event_type: type })}\n\n`;
const respond = (reply: any, stream: boolean): Response =>
  stream
    ? new Response(
        reply.steps.map((step: any, index: number) => event("step.start", { index, step }) + event("step.stop", { index })).join("") +
          event("interaction.completed", { interaction: { id: reply.id, status: reply.status, usage: reply.usage } }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      )
    : new Response(JSON.stringify(reply), { status: 200 });

const make = (bodies: any[], replies: any[], extra: Partial<AgentConfig> = {}) => {
  let n = 0;
  return new Agent({
    model: "google/gemini-3.5-flash-lite",
    apiKey: "k",
    runRetries: 0,
    tools: { look: tool({ name: "look", description: "Looks.", input: z.object({}), execute: () => "seen" }) },
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      return respond(replies[Math.min(n++, replies.length - 1)], body.stream === true);
    }) as unknown as typeof fetch,
    ...extra,
  });
};

for (const mode of ["run", "stream"] as const) {
  const send = (agent: Agent, prompt: string) => (mode === "run" ? agent.run(prompt) : agent.stream(prompt).result());

  describe(`a Google reply the history does not hold (${mode}())`, () => {
    it("an empty answer after a tool call does not stay the chain's end", async () => {
      const bodies: any[] = [];
      const agent = make(bodies, [toolCall, interaction("v1_empty", []), answer]);
      await send(agent, "look").catch(() => {});
      await send(agent, "again");
      const last = bodies.at(-1);
      expect(last.previous_interaction_id).toBeUndefined(); // the history is sent whole
      expect(JSON.stringify(last.input)).toContain("seen");
    });

    it("nor does an answer dropped because it passed a token limit", async () => {
      const bodies: any[] = [];
      const big = interaction("v1_big", answer.steps, "completed", 500);
      const agent = make(bodies, [toolCall, big, answer], { limits: { maxTotalTokens: 100 } });
      await expect(send(agent, "look")).rejects.toThrow("maxTotalTokens");
      await send(agent, "again");
      expect(bodies.at(-1).previous_interaction_id).toBeUndefined();
    });
  });
}
