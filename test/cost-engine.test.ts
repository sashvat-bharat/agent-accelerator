import { describe, it, expect } from "bun:test";
import { priceUsage } from "../src/session/store.ts";
import { UsageLimit } from "../src/agent/usage-limit.ts";
import { BudgetExceededError, ConfigError } from "../src/types/errors.ts";

describe("exact micro-USD cost engine", () => {
  it("accumulates fractional USD without floating-point drift in UsageLimit", () => {
    const cap = new UsageLimit({ maxCostUsd: 0.3 });
    cap.begin(() => ({ tokens: 0, microUSD: 0 }));
    cap.add(10, 100_000); // $0.10
    cap.add(10, 200_000); // $0.20
    expect(cap.spent()).toEqual({ tokens: 20, costUsd: 0.3 });
    expect(() => cap.check()).toThrow(BudgetExceededError);
    // Raising the limit unblocks immediately while preserving exact totals.
    cap.setLimit({ maxCostUsd: 0.300001 });
    expect(() => cap.check()).not.toThrow();
    expect(cap.spent()).toEqual({ tokens: 20, costUsd: 0.3 });
  });

  it("accumulates many 1-micro-USD turns exactly", () => {
    const cap = new UsageLimit({ maxCostUsd: 1 });
    cap.begin(() => ({ tokens: 0, microUSD: 0 }));
    for (let i = 0; i < 1000; i++) cap.add(1, 1);
    expect(cap.spent()).toEqual({ tokens: 1000, costUsd: 0.001 });
  });

  it("rejects invalid live setLimit() updates", () => {
    const cap = new UsageLimit({ maxTotalTokens: 10 });
    expect(() => cap.setLimit({})).toThrow(ConfigError);
    expect(() => cap.setLimit({ maxCostUsd: 0 })).toThrow(ConfigError);
    expect(() => cap.setLimit({ maxTotalTokens: -5 })).toThrow(ConfigError);
  });

  it("prefers provider-reported cost (including explicit 0) over catalog prices", () => {
    const spec = { cost: { input: 10, output: 20 } } as any;
    const zero = priceUsage({ inputTokens: 1000, outputTokens: 1000, totalTokens: 2000, cost: { totalCost: 0 } }, spec);
    expect(zero?.totalCost).toBe(0);
    expect(zero?.source).toBe("provider");
    const reported = priceUsage(
      { inputTokens: 1000, outputTokens: 1000, totalTokens: 2000, cost: { totalCost: 0.012345 } },
      spec
    );
    expect(reported?.totalCost).toBe(0.012345);
    expect(reported?.breakdown.totalMicroUSD).toBe(12345);
  });

  it("prices input, output, cache reads, cache writes, and service tiers in integer micro-USD", () => {
    const spec = { cost: { input: 2, output: 10, cache_read: 0.5, cache_write: 4 } } as any;
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      totalTokens: 1_100_000,
      cachedTokens: 500_000,
      cacheWriteTokens: 200_000,
    };
    // Fresh input: 300k * $2/M = 600_000; cache read: 500k * $0.5/M = 250_000; cache write: 200k * $4/M = 800_000; output: 100k * $10/M = 1_000_000.
    const std = priceUsage(usage, spec);
    expect(std?.breakdown.totalMicroUSD).toBe(2_650_000);
    expect(std?.totalCost).toBe(2.65);

    const flex = priceUsage(usage, spec, { serviceTier: "flex" });
    expect(flex?.breakdown.totalMicroUSD).toBe(1_325_000);
    expect(flex?.totalCost).toBe(1.325);

    const priority = priceUsage(usage, spec, { serviceTier: "priority" });
    expect(priority?.breakdown.totalMicroUSD).toBe(5_300_000);
    expect(priority?.totalCost).toBe(5.3);
  });

  it("returns undefined (never $0) for unpriced models", () => {
    const res = priceUsage({ inputTokens: 100, outputTokens: 50, totalTokens: 150 }, undefined);
    expect(res).toBeUndefined();
  });
});
