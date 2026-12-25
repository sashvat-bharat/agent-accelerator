import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { Agent, tool, type AgentConfig, type StreamEvent } from "../src/index.ts";
import { sseFrame } from "./helpers.ts";

// On the last turn `maxTurns` allows, no turn is left to answer a steer or an `onYield` message: a steer waits and
// becomes a follow-up run that answers it, and `onYield` is not asked. Before, both went into the history unanswered.
const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
// One chat reply, streamed when the request asks for it.
const reply = (stream: boolean, message: Record<string, unknown>, finish: string): Response =>
  stream
    ? new Response(
        sseFrame({
          id: "r",
          choices: [
            {
              delta: message.tool_calls
                ? { tool_calls: (message.tool_calls as Record<string, unknown>[]).map((c, index) => ({ index, ...c })) }
                : { content: message.content },
            },
          ],
        }) +
          sseFrame({ id: "r", choices: [{ delta: {}, finish_reason: finish }], usage }) +
          "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } }
      )
    : new Response(
        JSON.stringify({ id: "r", choices: [{ message: { role: "assistant", ...message }, finish_reason: finish }], usage }),
        { status: 200 }
      );
// The model answers its last user message; "start" waits for `open()` before answering, "tools" calls `slow`, which waits too.
const setup = (config: Partial<AgentConfig> = {}) => {
  const requests: string[][] = [];
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let started!: () => void;
  const busy = new Promise<void>((r) => (started = r));
  const fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const users = body.messages.filter((m: { role: string }) => m.role === "user").map((m: { content: string }) => m.content);
    requests.push(users);
    const last = body.messages.at(-1);
    if (last.role === "user" && last.content === "tools")
      return reply(body.stream === true, { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "slow", arguments: "{}" } }] }, "tool_calls");
    if (last.role === "user" && last.content === "start") {
      started();
      await gate;
    }
    return reply(body.stream === true, { content: `answer to ${users.at(-1)}` }, "stop");
  }) as unknown as typeof globalThis.fetch;
  const slow = tool({ name: "slow", description: "slow", input: z.object({}), execute: async () => (started(), await gate, "done") });
  const agent = new Agent({ model: "groq/m", apiKey: "k", baseUrl: "https://x.test/v1", fetch, tools: { slow }, runRetries: 0, maxTurns: 1, ...config });
  return { agent, requests, open, busy };
};
// The roles of the saved conversation, with the text of each user message.
const history = (agent: Agent) =>
  agent.context.messages.map((m) => (m.role === "user" ? `user: ${String(m.content)}` : m.role));
const text = (events: StreamEvent[]) => events.filter((e) => e.type === "text_delta").map((e) => e.delta).join("");

for (const mode of ["run", "stream"] as const) {
  const start = (agent: Agent, prompt: string) => (mode === "run" ? agent.run(prompt) : agent.stream(prompt).result());

  describe(`the last allowed turn (${mode}())`, () => {
    it("a steer during a turn with no tool calls is answered by a follow-up run", async () => {
      const { agent, requests, open, busy } = setup();
      const first = start(agent, "start");
      await busy;
      const steered = agent.steer("steer");
      open();
      expect((await first).text).toBe("answer to start");
      expect((await steered).text).toBe("answer to steer");
      expect(requests.at(-1)).toEqual(["start", "steer"]);
      expect(history(agent)).toEqual(["user: start", "assistant", "user: steer", "assistant"]);
    });

    it("a steer during a tool turn is answered by a follow-up run", async () => {
      const { agent, requests, open, busy } = setup();
      const first = start(agent, "tools");
      await busy;
      const steered = agent.steer("steer");
      open();
      const res = await first;
      expect(res.toolResults.map((r) => r.name)).toEqual(["slow"]);
      expect((await steered).text).toBe("answer to steer");
      expect(requests.at(-1)).toEqual(["tools", "steer"]);
    });

    it("onYield is not asked after the last turn, so no unanswered message stays behind", async () => {
      let asked = 0;
      const { agent, open } = setup({
        maxTurns: 2,
        hooks: {
          onYield: () => {
            asked++;
            return { continue: "more" };
          },
        },
      });
      open();
      const res = await start(agent, "start");
      expect([res.text, asked]).toEqual(["answer to more", 1]);
      expect(history(agent)).toEqual(["user: start", "assistant", "user: more", "assistant"]);
    });

    it("a streamed steer on the last turn streams the follow-up that answers it", async () => {
      const { agent, open, busy } = setup();
      const first = start(agent, "start");
      await busy;
      const steer = agent.stream("steer", { enqueue: "steer" });
      const events: StreamEvent[] = [];
      const reading = (async () => {
        for await (const e of steer) events.push(e);
      })();
      open();
      expect((await first).text).toBe("answer to start");
      await reading;
      expect([(await steer.result()).text, text(events)]).toEqual(["answer to steer", "answer to steer"]);
    });

    it("rejects an invalid steer prompt instead of silently dropping it as success", async () => {
      const { agent, open, busy } = setup({ maxTurns: 3 });
      const first = start(agent, "tools");
      await busy;
      const steered = agent.steer([{ type: "bogus" } as never]);
      open();
      await first;
      await expect(steered).rejects.toThrow();
    });
  });
}

describe("before the last turn", () => {
  it("a steer still joins the same run", async () => {
    const { agent, open, busy } = setup({ maxTurns: 2 });
    const first = agent.run("start");
    await busy;
    const steered = agent.steer("steer");
    open();
    const res = await first;
    expect(await steered).toBe(res);
    expect(res.text).toBe("answer to steer");
  });
});

describe("a steer that reaches a helper too late for its turn", () => {
  it("runs as a follow-up, and both runs' turns and tokens are reported", async () => {
    const { fauxProvider } = await import("../src/index.ts");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const faux = fauxProvider(
      [
        async () => {
          if (++calls === 1) await gate;
          return { text: `answer ${calls}`, usage: { inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 } };
        },
      ],
      { repeatLast: true }
    );
    const lead = new Agent({ ...faux.config, maxTurns: 1, dynamicSubagents: { model: faux.config.model } });
    const launch = await lead.workers.spawn({ name: "w", task: "go" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    lead.workers.steer(launch.id, "also this");
    release();
    const reply = await lead.workers.wait(launch.id);
    expect([reply.text, reply.metadata.model, reply.metadata.turns, reply.metadata.usage.totalTokens]).toEqual([
      "answer 2",
      "faux-model",
      2,
      3_000,
    ]);
    await lead.close();
  });
});
