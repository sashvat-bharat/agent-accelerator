import { describe, expect, it } from "bun:test";
import { Agent, ModelProvider, type AgentConfig } from "../src/index.ts";

// A worker model given as a `ModelProvider` result keeps its own key, address and thinking level in every worker.

interface Sent {
  url: string;
  key: string;
  model: string;
  body: Record<string, unknown>;
}
const answer = (content: string) =>
  new Response(
    `data: ${JSON.stringify({ id: "r", choices: [{ delta: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
const recording = (sent: Sent[]) =>
  (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const key = new Headers(init.headers).get("authorization") ?? "";
    sent.push({ url: String(url), key, model: body.model, body });
    return answer("done");
  }) as unknown as typeof fetch;

const lead = (sent: Sent[], config: Partial<AgentConfig>) =>
  new Agent({ model: "big/lead-m", apiKey: "LEAD-KEY", baseUrl: "https://lead.test/v1", fetch: recording(sent), ...config });
const own = ModelProvider.OpenAICompatible("small/worker-m", "WORKER-KEY", { baseUrl: "https://worker.test/v1" });
const work = async (agent: Agent) => {
  const { id } = await agent.workers.spawn({ name: "w", task: "go" });
  return agent.workers.wait(id);
};

describe("a worker model with its own key and address", () => {
  it("is used by dynamic workers", async () => {
    const sent: Sent[] = [];
    const reply = await work(lead(sent, { dynamicSubagents: { model: own } }));
    expect(reply.error).toBeUndefined();
    expect([sent[0]!.url, sent[0]!.key, sent[0]!.model]).toEqual(["https://worker.test/v1/chat/completions", "Bearer WORKER-KEY", "worker-m"]);
  });

  it("is used by a sub-agent written as data, which has no model of its own", async () => {
    const sent: Sent[] = [];
    const agent = lead(sent, {
      dynamicSubagents: { enabled: false, model: own },
      subagents: [{ name: "helper", description: "Helps.", instructions: "Help." }],
    });
    const { id } = await agent.workers.launchFixed({ template: agent.fixedWorker("helper")!, name: "helper", task: "go" });
    expect((await agent.workers.wait(id)).error).toBeUndefined();
    expect([sent[0]!.url, sent[0]!.key]).toEqual(["https://worker.test/v1/chat/completions", "Bearer WORKER-KEY"]);
  });

  it("never gets the main agent's key sent to its own address", async () => {
    const sent: Sent[] = [];
    // The same provider prefix as the main model, another server (a local one needs no key), no key of its own.
    const elsewhere = ModelProvider.OpenAICompatible("big/worker-m", undefined, { baseUrl: "http://localhost:9/v1" });
    await work(lead(sent, { dynamicSubagents: { model: elsewhere } }));
    // The same for a sub-agent written as data whose own model brings only an address.
    const agent = lead(sent, { subagents: [{ name: "helper", description: "Helps.", instructions: "Help.", model: elsewhere }] });
    const { id } = await agent.workers.launchFixed({ template: agent.fixedWorker("helper")!, name: "helper", task: "go" });
    await agent.workers.wait(id);
    expect(sent.map((s) => [s.url, s.key])).toEqual([
      ["http://localhost:9/v1/chat/completions", ""],
      ["http://localhost:9/v1/chat/completions", ""],
    ]);
  });
});

describe("a sub-agent written as data", () => {
  it("has the main agent's turn limit and service tier, as dynamic workers do", () => {
    const agent = lead([], {
      maxTurns: 1,
      serviceTier: "flex",
      dynamicSubagents: { enabled: false, model: own },
      subagents: [{ name: "helper", description: "Helps.", instructions: "Help." }],
    });
    const helper = agent.fixedWorker("helper")!;
    expect([helper.maxTurns, helper.serviceTier]).toEqual([1, "flex"]);
  });
});
