// 1.0 keeps one name per option: the reasoning option is `thinking` everywhere (Agent, run, `dynamicSubagents`,
// `ModelProvider.*`), tool retries are `maxAttempts`, and there is one helper per provider.
import { describe, it, expect } from "bun:test";
import { Agent, ModelProvider } from "../src/index.ts";
import type { ToolDefinition } from "../src/index.ts";
import { executeToolCalls } from "../src/tools/executor.ts";
import { buildDynamicWorkerConfig } from "../src/agent/worker.ts";

const MODEL = "groq/test-model";

describe("one name per option", () => {
  it("ModelProvider has one helper per provider", () => {
    expect(Object.keys(ModelProvider).sort()).toEqual(["Anthropic", "GoogleGenAI", "OpenAI", "OpenAICompatible", "OpenRouter"]);
    expect(ModelProvider.OpenAICompatible("bare-id").model).toBe("custom/bare-id");
  });

  it("a ModelProvider `thinking` is the agent's level unless the agent sets its own", () => {
    const pinned = ModelProvider.OpenAICompatible(MODEL, "k", { thinking: "low" });
    expect(pinned).toEqual({ model: MODEL, apiKey: "k", baseUrl: undefined, thinking: "low" });
    expect(new Agent({ model: pinned }).thinkingConfig?.level).toBe("low");
    expect(new Agent({ model: pinned, thinking: "high" }).thinkingConfig?.level).toBe("high");
  });

  it("dynamicSubagents.thinking is the workers' level, else the parent's", () => {
    const job = { name: "w", instructions: "i", sessionId: "w1", tools: {} };
    const own = new Agent({ model: MODEL, apiKey: "k", thinking: "high", dynamicSubagents: { model: MODEL, thinking: "low" } });
    expect(buildDynamicWorkerConfig(own, job).thinking).toBe("low");
    const plain = new Agent({ model: MODEL, apiKey: "k", thinking: "high", dynamicSubagents: { model: MODEL } });
    expect(buildDynamicWorkerConfig(plain, job).thinking).toBe("high");
  });

  it("maxAttempts retries a hand-written tool definition too", async () => {
    let attempts = 0;
    const flaky: ToolDefinition = {
      name: "flaky",
      description: "fails once",
      maxAttempts: 2,
      execute: async () => {
        attempts++;
        if (attempts === 1) throw Object.assign(new Error("temporary outage"), { status: 503 });
        return "ok";
      },
    };
    const [result] = await executeToolCalls({ tools: { flaky }, toolCalls: [{ id: "c1", name: "flaky", arguments: {} }] });
    expect(attempts).toBe(2);
    expect(result?.isError).toBeFalsy();
  });
});
