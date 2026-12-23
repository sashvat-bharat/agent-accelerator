import { describe, it, expect, afterEach } from "bun:test";
import { z } from "zod";
import { Agent, tool, ConfigError, telemetryBus } from "../src/index.ts";
import { RUN_RETRY_DELAYS_MS } from "../src/agent/agent.ts";

const realDelays = [...RUN_RETRY_DELAYS_MS];
afterEach(() => {
  RUN_RETRY_DELAYS_MS.splice(0, RUN_RETRY_DELAYS_MS.length, ...realDelays);
});
const fastRetries = (ms = 1) => RUN_RETRY_DELAYS_MS.splice(0, RUN_RETRY_DELAYS_MS.length, ms, ms, ms, ms);

const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const text = (t: string) => json({ id: "r", choices: [{ message: { role: "assistant", content: t }, finish_reason: "stop" }], usage });
const fail = (status: number) => json({ error: { message: `http ${status}` } }, status);
const toolCall = (name: string) =>
  json({ id: "r", choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: "{}" } }] } }], usage });

// An agent whose provider answers with the given sequence; the provider's own retry is off so each attempt is one request.
function agentWith(answers: Array<() => Response>, extra: Record<string, unknown> = {}) {
  const bodies: any[] = [];
  let n = 0;
  const agent = new Agent({
    model: "groq/test-model",
    apiKey: "k",
    baseUrl: "https://example.test/v1",
    retry: { maxRetries: 0 },
    fetch: (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return answers[Math.min(n++, answers.length - 1)]!();
    }) as unknown as typeof fetch,
    ...extra,
  });
  return { agent, bodies };
}
const codes = (): { seen: string[]; off: () => void } => {
  const seen: string[] = [];
  return { seen, off: telemetryBus.onEvent((e) => seen.push(e.code)) };
};

describe("failed-run retry", () => {
  it("tries a transient failure again from the same conversation and then succeeds", async () => {
    fastRetries();
    const { seen, off } = codes();
    const { agent, bodies } = agentWith([() => fail(503), () => fail(503), () => text("finally")]);
    try {
      const res = await agent.run("hello");
      expect(res.text).toBe("finally");
      expect(bodies).toHaveLength(3);
      expect(bodies.at(-1).messages.filter((m: any) => m.role === "user")).toHaveLength(1); // the prompt is not added again
      expect(seen.filter((c) => c === "agent.run_retry")).toHaveLength(2);
    } finally {
      off();
    }
  });

  it("gives up after runRetries and surfaces the provider error", async () => {
    fastRetries();
    const { agent, bodies } = agentWith([() => fail(503)], { runRetries: 2 });
    await expect(agent.run("hello")).rejects.toThrow(/503/);
    expect(bodies).toHaveLength(3); // 1 attempt + 2 retries
  });

  it("runRetries: 0 turns it off", async () => {
    const { agent, bodies } = agentWith([() => fail(503)], { runRetries: 0 });
    await expect(agent.run("hello")).rejects.toThrow();
    expect(bodies).toHaveLength(1);
  });

  it("never retries a bad key or a bad request", async () => {
    fastRetries();
    for (const status of [400, 401, 403, 404]) {
      const { agent, bodies } = agentWith([() => fail(status)]);
      await expect(agent.run("hello")).rejects.toThrow();
      expect(bodies).toHaveLength(1);
    }
  });

  it("does not repeat a tool that already ran: the retry continues after its result", async () => {
    fastRetries();
    let ran = 0;
    const lookup = tool({ description: "d", input: z.object({}), execute: async () => `result ${++ran}` });
    const { agent, bodies } = agentWith([() => toolCall("lookup"), () => fail(503), () => text("done")], { tools: { lookup } });
    const res = await agent.run("go");
    expect(res.text).toBe("done");
    expect(ran).toBe(1);
    expect(bodies).toHaveLength(3);
    expect(bodies[2].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content)).toEqual(["result 1"]);
    expect(res.toolResults.map((r) => r.result)).toEqual(["result 1"]); // the first attempt's work is reported, not hidden
    expect(res.toolCalls).toHaveLength(1);
    expect(res.usage.totalTokens).toBe(8); // the tool turn (4) + the final turn (4)
  });

  it("reports the workers of a failed attempt in the final response", async () => {
    fastRetries();
    const sse = (t: string) =>
      new Response(`data: ${JSON.stringify({ id: "w", choices: [{ delta: { content: t }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    const helper = new Agent({
      name: "helper",
      model: "groq/test-model",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      fetch: (async () => sse("worker answer")) as unknown as typeof fetch,
    });
    const { buildAgentTools } = await import("../src/agent/delegation.ts");
    const callHelper = () =>
      json({ id: "r", choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "helper", arguments: '{"task":"look it up"}' } }] } }], usage });
    const { agent, bodies } = agentWith([callHelper, () => fail(503), () => text("done")], { tools: buildAgentTools([helper]) });
    const res = await agent.run("go");
    expect(res.text).toBe("done");
    expect(bodies).toHaveLength(3);
    expect(res.subagents.map((s) => [s.name, s.text])).toEqual([["helper", "worker answer"]]); // attempt 1's worker is not lost
    expect(res.usage.totalTokens).toBe(12); // tool turn (4) + worker (4) + final turn (4), nothing counted twice
  });

  it("keeps the agent busy while it waits, so a new run() queues behind the retry", async () => {
    RUN_RETRY_DELAYS_MS.splice(0, RUN_RETRY_DELAYS_MS.length, 60, 60, 60, 60);
    const { agent, bodies } = agentWith([() => fail(503), () => text("one"), () => text("two")]);
    const first = agent.run("first");
    await new Promise((r) => setTimeout(r, 20)); // inside the wait
    expect(agent.isBusy).toBe(true);
    const second = agent.run("second"); // queued, not started in between
    expect((await first).text).toBe("one");
    expect((await second).text).toBe("two");
    expect(bodies.map((b) => b.messages.filter((m: any) => m.role === "user").length)).toEqual([1, 1, 2]);
  });

  it("an interrupt during the wait ends the run as aborted, with no further request", async () => {
    RUN_RETRY_DELAYS_MS.splice(0, RUN_RETRY_DELAYS_MS.length, 5_000, 5_000, 5_000, 5_000);
    const { agent, bodies } = agentWith([() => fail(503)]);
    const run = agent.run("hello");
    await new Promise((r) => setTimeout(r, 20));
    agent.interrupt();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(bodies).toHaveLength(1);
  });

  // A tool that counts its runs, and the roles of the saved history.
  const sender = () => {
    const state = { sent: 0 };
    const send = tool({ description: "d", input: z.object({}), execute: async () => `sent ${++state.sent}` });
    return { state, tools: { send } };
  };
  const roles = (agent: Agent) => agent.context.messages.map((m) => m.role);

  it('with onFailure "rollback", a retry still does not run the tool again', async () => {
    fastRetries();
    const { state, tools } = sender();
    const { agent, bodies } = agentWith([() => toolCall("send"), () => fail(503), () => text("done")], {
      tools,
      onFailure: "rollback",
    });
    expect((await agent.run("go")).text).toBe("done");
    expect(state.sent).toBe(1);
    expect(bodies[2].messages.filter((m: any) => m.role === "tool")).toHaveLength(1);
  });

  it('with onFailure "rollback", history is restored once the last attempt has failed', async () => {
    fastRetries();
    const { state, tools } = sender();
    const { agent } = agentWith([() => toolCall("send"), () => fail(503)], { tools, onFailure: "rollback", runRetries: 2 });
    await expect(agent.run("go")).rejects.toThrow(/503/);
    expect(state.sent).toBe(1);
    expect(roles(agent)).toEqual(["user"]);
  });

  it('"auto" remembers that a tool ran in an earlier attempt', async () => {
    fastRetries();
    const { tools } = sender();
    const { agent } = agentWith([() => toolCall("send"), () => fail(503), () => fail(400)], { tools });
    await expect(agent.run("go")).rejects.toThrow(/400/);
    expect(roles(agent)).toEqual(["user", "assistant", "tool"]);
  });

  it("a message steered in during the run is still there for the retry", async () => {
    fastRetries();
    let steered: Promise<unknown> | undefined;
    const holder: { agent?: Agent } = {};
    const { agent, bodies } = agentWith([
      () => {
        steered = holder.agent!.steer("also say goodbye");
        return text("hello");
      },
      () => fail(503),
      () => text("hello and goodbye"),
    ]);
    holder.agent = agent;
    expect((await agent.run("say hello")).text).toBe("hello and goodbye");
    await steered;
    expect(JSON.stringify(bodies[2].messages)).toContain("also say goodbye");
    expect(roles(agent)).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("a failing onYield hook makes the retry ask for the answer again, not continue after it", async () => {
    fastRetries();
    let asked = 0;
    const { agent, bodies } = agentWith([() => text("first"), () => text("second")], {
      hooks: {
        onYield: () => {
          if (++asked === 1) throw Object.assign(new Error("judge is down"), { status: 503 });
          return undefined;
        },
      },
    });
    expect((await agent.run("hello")).text).toBe("second");
    expect(bodies[1].messages.map((m: any) => m.role)).toEqual(["user"]);
    expect(roles(agent)).toEqual(["user", "assistant"]);
  });

  // The same tool call as `toolCall`, as a stream.
  const streamedCall = () => {
    const call = { index: 0, id: "call_1", type: "function", function: { name: "send", arguments: "{}" } };
    const chunk = { id: "r", choices: [{ delta: { tool_calls: [call] }, finish_reason: "tool_calls" }], usage };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  it('stream(), which never retries, applies onFailure "rollback" at its first failure', async () => {
    const { state, tools } = sender();
    const { agent } = agentWith([streamedCall, () => fail(503)], { tools, onFailure: "rollback" });
    await expect(agent.stream("go").result()).rejects.toThrow(/503/);
    expect(state.sent).toBe(1);
    expect(roles(agent)).toEqual(["user"]);
  });

  it("a forced tool choice is not forced again once the run has called a tool", async () => {
    fastRetries();
    for (const toolChoice of ["required", { tool: "send" }]) {
      const { state, tools } = sender();
      const { agent, bodies } = agentWith([() => toolCall("send"), () => fail(503), () => text("done")], { tools, toolChoice });
      await agent.run("go");
      expect(state.sent).toBe(1);
      expect(bodies[0].tool_choice).not.toBe("auto");
      expect(bodies[2].tool_choice ?? "auto").toBe("auto");
    }
  });

  it("a retry still forces the tool when no model turn got through", async () => {
    fastRetries();
    const { tools } = sender();
    const { agent, bodies } = agentWith([() => fail(503), () => toolCall("send"), () => text("done")], { tools, toolChoice: "required" });
    await agent.run("go");
    expect(bodies[1].tool_choice).toBe("required");
  });

  it("stream() forces a tool on its first turn only", async () => {
    const { tools } = sender();
    const { agent, bodies } = agentWith([streamedCall, () => fail(503)], { tools, toolChoice: "required" });
    await expect(agent.stream("go").result()).rejects.toThrow(/503/);
    expect(bodies.map((b) => b.tool_choice ?? "auto")).toEqual(["required", "auto"]);
  });

  it("does not apply to stream()", async () => {
    fastRetries();
    const { agent, bodies } = agentWith([() => fail(503), () => text("late")]);
    await expect(agent.stream("hello").result()).rejects.toThrow();
    expect(bodies).toHaveLength(1);
  });

  it("rejects a bad runRetries", () => {
    for (const bad of [-1, 1.5, "3" as never]) {
      expect(() => new Agent({ model: "google/gemini-3.5-flash-lite", runRetries: bad })).toThrow(ConfigError);
    }
  });
});

describe("a structured answer that does not parse", () => {
  const output = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
  // A chat reply, streamed when the request asks for it.
  const reply = (content: string, stream: boolean) =>
    stream
      ? new Response(
          `data: ${JSON.stringify({ id: "r", choices: [{ delta: { content }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } }
        )
      : text(content);

  for (const mode of ["run", "stream"] as const) {
    it(`${mode}(): fails and is rolled back out of the history, unless onFailure is "keep"`, async () => {
      for (const [onFailure, history] of [
        ["auto", ["user"]],
        ["rollback", ["user"]],
        ["keep", ["user", "assistant"]],
      ] as const) {
        const { agent } = agentWith([() => reply("not json", mode === "stream")], { output, onFailure, runRetries: 0 });
        const run = mode === "run" ? agent.run("q") : agent.stream("q").result();
        await expect(run).rejects.toMatchObject({ name: "ValidationError", partial: { text: "not json" } });
        expect(agent.context.messages.map((m) => m.role)).toEqual([...history]);
      }
    });
  }
});

describe("the limits and the error of a retried run count every attempt", () => {
  const send = tool({ name: "send", description: "Sends.", input: z.object({}), execute: () => "sent" });
  const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: any) => e);

  it("maxTurns and maxToolCallsPerRun are not started again by a retry", async () => {
    fastRetries();
    const calls = agentWith([() => toolCall("send"), () => fail(503), () => toolCall("send")], {
      tools: { send },
      limits: { maxTurns: 3, maxToolCallsPerRun: 1 },
    });
    const err = await failure(calls.agent.run("q"));
    expect([err.name, calls.bodies.length]).toEqual(["BudgetExceededError", 3]);
    expect(err.partial.toolCalls).toHaveLength(2); // both attempts

    const turns = agentWith([() => toolCall("send"), () => fail(503), () => toolCall("send"), () => text("never")], {
      tools: { send },
      limits: { maxTurns: 2 },
    });
    const res = await turns.agent.run("q");
    expect([res.finishReason, turns.bodies.length]).toEqual(["max_turns", 3]); // two answers, one failed request
  });

  it("a failed request is not a turn: maxTurns 1 is still retried", async () => {
    fastRetries();
    const { agent } = agentWith([() => fail(503), () => text("ok")], { limits: { maxTurns: 1 } });
    expect((await agent.run("q")).text).toBe("ok");
  });

  it("maxTotalTokens counts the tokens of earlier attempts", async () => {
    fastRetries();
    const { agent } = agentWith([() => toolCall("send"), () => fail(503), () => text("ok")], {
      tools: { send },
      limits: { maxTotalTokens: Math.floor(usage.total_tokens * 1.5) },
    });
    expect((await failure(agent.run("q"))).name).toBe("BudgetExceededError");
  });

  it("turns are numbered on from the earlier attempts, and the run's time covers them", async () => {
    fastRetries();
    RUN_RETRY_DELAYS_MS.splice(0, RUN_RETRY_DELAYS_MS.length, 60);
    const { agent } = agentWith([() => toolCall("send"), () => fail(503), () => text("ok")], { tools: { send } });
    const res = await agent.run("q");
    expect(res.timing!.turns.map((t) => t.turn)).toEqual([1, 2, 3]);
    expect(agent.runMarks[0]!.timing!.turns).toHaveLength(3);
    expect(res.durationMs).toBeGreaterThanOrEqual(55);
  });

  it("the error of the last attempt carries what the earlier ones did, also after an abort", async () => {
    fastRetries();
    const failed = agentWith([() => toolCall("send"), () => fail(503)], { tools: { send }, runRetries: 2 });
    const err = await failure(failed.agent.run("q"));
    expect(err.partial.toolCalls.map((c: { name: string }) => c.name)).toEqual(["send"]);
    expect([err.partial.usage.totalTokens, err.partial.turns]).toEqual([usage.total_tokens, 4]);

    RUN_RETRY_DELAYS_MS.splice(0, RUN_RETRY_DELAYS_MS.length, 5_000);
    const stopped = agentWith([() => toolCall("send"), () => fail(503)], { tools: { send } });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 60);
    const aborted = await failure(stopped.agent.run("q", { signal: controller.signal }));
    expect([aborted.name, aborted.partial.toolCalls.length]).toEqual(["AbortError", 1]);
  });
});
