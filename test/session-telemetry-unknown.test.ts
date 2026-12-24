import { describe, expect, test } from "bun:test";
import { Agent, SessionTelemetry, registerModel } from "../src/index.ts";
import { formatSessionBanner, type PersistedAgentSession } from "../src/session/store.ts";
import type { AgentResponse } from "../src/types/response.ts";
import { chatReply, recordingFetch } from "./helpers.ts";

// SessionTelemetry follows the SDK's cost rule: unknown stays unknown. A model without prices adds no made-up $0, and
// a model the catalog does not know shows no guessed context window.

const PRICED = "openai/gpt-5";
const UNKNOWN = "ollama/home-model";
const usage = (extra: Record<string, unknown> = {}) => ({ inputTokens: 1_000_000, outputTokens: 1_000, totalTokens: 1_001_000, ...extra });
// A response for formatBar.
const response = (model: string, extra: Record<string, unknown> = {}): AgentResponse =>
  ({ usage: usage(extra), provider: model.split("/")[0], model: model.split("/")[1], durationMs: 5, finishReason: "stop" }) as never;

describe("an unknown cost", () => {
  test("is undefined, counted in unpricedTurns, and left out of cost", () => {
    const t = new SessionTelemetry();
    expect(t.add(usage(), UNKNOWN)).toBeUndefined();
    expect(t.totals).toMatchObject({ cost: 0, unpricedTurns: 1, input: 1_000_000 });
    const known = t.add(usage(), PRICED);
    expect(known).toBeGreaterThan(0);
    expect(t.totals.cost).toBe(known as number);
    expect(t.totals.unpricedTurns).toBe(1);
  });

  test("the bar says unknown instead of $0.00: for the turn, for the total, and for the context of an unknown model", () => {
    const t = new SessionTelemetry();
    t.add(usage(), UNKNOWN);
    const bar = t.formatBar(response(UNKNOWN));
    expect(bar).toContain("cost unknown (+unknown)");
    expect(bar).toContain("context unknown");
    expect(bar).not.toContain("$0.00");
    t.add(usage(), PRICED);
    expect(t.formatBar(response(PRICED))).toMatch(/\$[\d.]+ \+ unknown \(\+\$[\d.]+\) [\d.]+%\//);
  });

  test("a cost already on the usage is used as it is, and a reported 0 is a known zero", () => {
    const t = new SessionTelemetry();
    expect(t.add(usage({ cost: { totalCost: 0 } }), UNKNOWN)).toBe(0);
    expect(t.add(usage({ cost: { totalCost: 0.25 } }), UNKNOWN)).toBe(0.25);
    expect(t.totals).toMatchObject({ cost: 0.25, unpricedTurns: 0 });
    expect(t.formatBar(response(UNKNOWN, { cost: { totalCost: 0 } }))).not.toContain("unknown (+unknown)");
  });

  test("agrees with usageReport() for a run on a model without prices", async () => {
    const net = recordingFetch(() => chatReply("hi"));
    const agent = new Agent({ model: "acme-unpriced/m", apiKey: "k", baseUrl: "https://unpriced.example/v1", fetch: net.fn, runRetries: 0 });
    const res = await agent.run("hello");
    const t = new SessionTelemetry();
    expect(t.add(res.usage, "acme-unpriced/m")).toBeUndefined();
    const report = agent.usageReport().total.cost;
    expect([report.unpricedTurns, report.totalUsd]).toEqual([1, null]);
    expect(t.totals.unpricedTurns).toBe(1);
  });
});

describe("saved totals", () => {
  test("totals saved before 0.9.9 load with no unpriced turns; the count is saved and restored", () => {
    const old = SessionTelemetry.fromSaved({ totals: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.5 } });
    expect(old.totals.unpricedTurns).toBe(0);
    const t = new SessionTelemetry();
    t.add(usage(), UNKNOWN);
    expect(SessionTelemetry.fromSaved({ totals: t.toJSON() }).totals.unpricedTurns).toBe(1);
  });

  test("the resume banner says the cost is unknown instead of $0.00", () => {
    const t = new SessionTelemetry();
    t.add(usage(), UNKNOWN);
    const saved = { messages: [], model: UNKNOWN, sessionId: "abcdef123456" } as unknown as PersistedAgentSession;
    expect(formatSessionBanner(saved, t, "/tmp/s.json")).toContain("cost unknown total");
  });

  test("formatBar shows the last turn's context share instead of cumulative totals and cache reads", () => {
    const model = "bar-test/ctx-1m";
    registerModel({ id: "ctx-1m", name: "ctx-1m", provider: "bar-test", contextWindow: 1_000_000, maxOutputTokens: 8_192, capabilities: {} });
    const t = new SessionTelemetry();
    const turnUsage = { inputTokens: 100_000, outputTokens: 1_000, totalTokens: 101_000, cachedTokens: 90_000 };
    t.add(turnUsage, model);
    t.add(turnUsage, model);
    t.add(turnUsage, model);
    const bar = t.formatBar({
      usage: turnUsage,
      provider: "bar-test",
      model: "ctx-1m",
      durationMs: 5,
      finishReason: "stop",
    } as never);
    expect(bar).toContain("10.1%/1.0M");
  });
});
