import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { Agent, tool, getProvider, AssistantMessageEventStream, type AgentResponse } from "../src/index.ts";

// Stopping a run: the next run must not overlap the stopped one, the failure says what was done, and a stop is never
// reported as a normal finish.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise<never>(() => {});
const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
const sse = (delta: unknown, finish: string) =>
  new Response(`data: ${JSON.stringify({ id: "r", choices: [{ delta, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
const whole = (content: string) =>
  new Response(JSON.stringify({ id: "r", choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const text = (content: string) => () => sse({ content }, "stop");
const toolCall = () => () => sse({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "slow", arguments: "{}" } }] }, "tool_calls");

// An agent answering with the given replies in order (the last repeats); `run()` is answered in one piece.
function agentWith(replies: Array<() => Response>, extra: Record<string, unknown> = {}) {
  const bodies: any[] = [];
  let n = 0;
  const agent = new Agent({
    model: "groq/test-model",
    apiKey: "k",
    baseUrl: "https://example.test/v1",
    runRetries: 0,
    retry: { maxRetries: 0 },
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      const reply = replies[Math.min(n++, replies.length - 1)]!;
      return body.stream ? reply() : whole("next answer");
    }) as unknown as typeof fetch,
    ...extra,
  });
  return { agent, bodies };
}

const history = (agent: Agent) =>
  agent.context.messages.map((m) => `${m.role}:${typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : p.type)).join("")}`);
const failure = (stream: AssistantMessageEventStream): Promise<any> => stream.result().then(() => undefined, (e) => e);

describe("a run started right after stream.cancel()", () => {
  // Each case leaves something of the cancelled run still under way when the next run starts.
  const late: Array<[string, Record<string, unknown>, Array<() => Response>]> = [
    [
      "a beforeRequest hook that answers late with a new history",
      {
        hooks: {
          beforeRequest: async (messages: any[]) => {
            if (messages.at(-1).content !== "first") return undefined;
            await sleep(40);
            return { history: [{ role: "user", content: "stale" }] };
          },
        },
      },
      [text("old")],
    ],
    [
      "an onYield hook that answers late with a new message",
      {
        hooks: {
          onYield: async (turn: { text: string }) => {
            if (turn.text !== "old") return undefined;
            await sleep(40);
            return { continue: "stale" };
          },
        },
      },
      [text("old"), text("never")],
    ],
    ["a tool that ignores the stop", { tools: { slow: tool({ description: "s", input: z.object({}), execute: async () => (await sleep(40), "late") }) } }, [toolCall()]],
  ];
  for (const [name, extra, replies] of late)
    it(`keeps its own history: ${name}`, async () => {
      const { agent } = agentWith(replies, extra);
      const first = agent.stream("first");
      const stopped = failure(first);
      await sleep(15);
      first.cancel();
      const next = await agent.run("second");
      await sleep(60); // whatever the cancelled run still had under way has happened by now
      expect((await stopped).name).toBe("AbortError");
      expect(next.text).toBe("next answer");
      const saved = history(agent);
      expect(saved.slice(-2)).toEqual(["user:second", "assistant:next answer"]);
      expect(saved[0]).toBe("user:first");
      expect(saved.join()).not.toContain("stale");
    });
});

describe("stopping a streamed run", () => {
  const slow = tool({ description: "s", input: z.object({}), execute: never });
  const stops: Array<[string, (agent: Agent, stream: AssistantMessageEventStream) => void]> = [
    ["stream.cancel()", (_agent, stream) => stream.cancel()],
    ["interrupt()", (agent) => agent.interrupt()],
  ];
  for (const [name, stop] of stops)
    it(`says what was done and spent: ${name}`, async () => {
      const { agent } = agentWith([toolCall()], { tools: { slow } });
      const stream = agent.stream("go");
      const stopped = failure(stream);
      await sleep(15);
      stop(agent, stream);
      const err = await stopped;
      expect(err.name).toBe("AbortError");
      expect(err.partial.usage.totalTokens).toBe(4);
      expect(err.partial.toolCalls.map((c: any) => c.name)).toEqual(["slow"]);
      expect(err.partial.timing.durationMs).toBeGreaterThan(0);
    });

  it("says it too for a queued stream that had started", async () => {
    const { agent } = agentWith([text("one"), toolCall()], { tools: { slow } });
    const first = agent.stream("first");
    const queued = agent.stream("second", { enqueue: "queue" });
    const stopped = failure(queued);
    await first.result();
    await sleep(15);
    queued.cancel();
    expect((await stopped).partial.toolCalls.map((c: any) => c.name)).toEqual(["slow"]);
  });

  it("settles when the stop lands while the provider stream is being made, whatever that stream does", async () => {
    const provider = getProvider("google");
    const real = provider.stream;
    const holder: { agent?: Agent } = {};
    provider.stream = () => {
      holder.agent!.interrupt(); // before the run has the stream in hand
      return new AssistantMessageEventStream(); // never ends by itself, and no signal reaches it
    };
    try {
      const agent = new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", runRetries: 0 });
      holder.agent = agent;
      await expect(agent.stream("go").result()).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      provider.stream = real;
    }
  });

  it("does not wait for a hook that never answers", async () => {
    for (const hooks of [{ beforeRequest: never }, { onYield: never }]) {
      const { agent } = agentWith([text("old")], { hooks });
      const stream = agent.stream("go");
      const stopped = failure(stream);
      await sleep(15);
      stream.cancel();
      expect((await stopped).name).toBe("AbortError");
      expect(agent.isBusy).toBe(false);
    }
  });
});

describe("a stop while the final check runs", () => {
  it("is still an abort when a done listener cancels the stream", async () => {
    const { agent } = agentWith([text("done")]);
    const stream = agent.stream("go");
    stream.on("done", () => stream.cancel());
    await expect(stream.result()).rejects.toMatchObject({ name: "AbortError" });
  });

  it("is an abort, not a normal finish, for run() and stream()", async () => {
    for (const streamed of [false, true]) {
      const holder: { agent?: Agent } = {};
      const { agent } = agentWith([text("done")], { hooks: { onYield: () => void holder.agent!.interrupt() } });
      holder.agent = agent;
      const run: Promise<AgentResponse> = streamed ? agent.stream("go").result() : agent.run("go");
      await expect(run).rejects.toMatchObject({ name: "AbortError" });
    }
  });
});
