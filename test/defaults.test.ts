import { describe, it, expect } from "bun:test";
import { Agent, setConfigs } from "../src/index.ts";
import { SETTING_KEYS } from "../src/config/settings.ts";
import { buildDynamicWorkerConfig } from "../src/agent/worker.ts";

// The spending caps come from the program's settings (`usage_limit`, `scheduled_action_budget`).
const settings = (values: Record<string, unknown> = {}) =>
  setConfigs({ values: { catalog_refresh: "off", ...values }, editable: [...SETTING_KEYS] });

const mk = (extra: Record<string, unknown> = {}) =>
  new Agent({ model: "groq/p", apiKey: "k", baseUrl: "https://x/v1", ...extra });
const withDyn = (extra: Record<string, unknown> = {}) =>
  mk({ dynamicSubagents: { model: "groq/w" }, ...extra });

describe("sessionBudget from the settings", () => {
  it("no cap anywhere: no session total", () => {
    expect(mk().chat).toBeUndefined();
  });

  it("the usage_limit setting sets the cap, per field", () => {
    settings({ usage_limit: { max_cost_usd: 5, max_total_tokens: 1000 } });
    expect(mk().chat?.limit).toEqual({ maxCostUsd: 5, maxTotalTokens: 1000 });
  });

  it("the Agent's own value wins over the setting, field by field", () => {
    settings({ usage_limit: { max_cost_usd: 2, max_total_tokens: 1000 } });
    expect(mk({ sessionBudget: { maxTotalTokens: 50 } }).chat?.limit).toEqual({ maxCostUsd: 2, maxTotalTokens: 50 });
    expect(mk({ sessionBudget: { maxCostUsd: 9, maxTotalTokens: 50 } }).chat?.limit).toEqual({ maxCostUsd: 9, maxTotalTokens: 50 });
  });

  it("a new setConfigs replaces the earlier one", () => {
    settings({ usage_limit: { max_cost_usd: 2 } });
    expect(mk().chat?.limit).toEqual({ maxCostUsd: 2 });
    settings({});
    expect(mk().chat).toBeUndefined();
  });
});

describe("workers the SDK builds never take the settings", () => {
  it("a scheduled run or chat worker never creates its own sessionBudget from settings", () => {
    settings({ usage_limit: { max_cost_usd: 1, max_total_tokens: 100 } });
    const parent = withDyn();
    expect(parent.chat?.limit).toEqual({ maxCostUsd: 1, maxTotalTokens: 100 }); // the agent you built does
    const common = { name: "w", instructions: "", sessionId: "s", tools: {} };
    const oneShot = new Agent(buildDynamicWorkerConfig(parent, common));
    const persistent = new Agent(buildDynamicWorkerConfig(parent, { ...common, persistent: {} }));
    expect(oneShot.chat).toBeUndefined(); // a scheduled run is outside the session
    expect(persistent.chat).toBeUndefined(); // a chat worker is handed its parent's total by the registry, never a new one
  });
});
