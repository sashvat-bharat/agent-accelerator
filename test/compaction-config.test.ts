import { describe, it, expect } from "bun:test";
import {
  checkCompactionPercent,
  checkContextWindow,
  parseCompactionTokens,
  resolveCompactionThreshold,
} from "../src/config/compaction.ts";
import { ConfigError } from "../src/types/errors.ts";

describe("compaction threshold parser and validator", () => {
  it("parses exact token integers and shorthand strings", () => {
    expect(parseCompactionTokens(128000)).toBe(128000);
    expect(parseCompactionTokens(1048576)).toBe(1048576);
    expect(parseCompactionTokens("128K")).toBe(128_000);
    expect(parseCompactionTokens("256k")).toBe(256_000);
    expect(parseCompactionTokens("850K")).toBe(850_000);
    expect(parseCompactionTokens("1M")).toBe(1_000_000);
    expect(parseCompactionTokens("1.5m")).toBe(1_500_000);
    for (const bad of [0, -100, 12.5, "abc", "0K", "-10K", ""]) {
      expect(() => parseCompactionTokens(bad)).toThrow(ConfigError);
    }
  });

  it("validates compaction_at_percent between 10 and 95", () => {
    expect(checkCompactionPercent(10)).toBe(10);
    expect(checkCompactionPercent(90)).toBe(90);
    expect(checkCompactionPercent(95)).toBe(95);
    for (const bad of [9, 96, 0, -5, "90", NaN, Infinity]) {
      expect(() => checkCompactionPercent(bad)).toThrow(ConfigError);
    }
  });

  it("validates context_window as positive integer", () => {
    expect(checkContextWindow(200_000)).toBe(200_000);
    for (const bad of [0, -1, 100.5, "200K"]) {
      expect(() => checkContextWindow(bad)).toThrow(ConfigError);
    }
  });

  it("strictly requires contextWindow, forbids setting both thresholds, and checks bounds", () => {
    expect(() => resolveCompactionThreshold({ model: "custom/m", contextWindow: undefined })).toThrow(
      /context window length is unknown/
    );
    expect(() =>
      resolveCompactionThreshold({
        model: "google/gemini",
        contextWindow: 200_000,
        compactionAt: "128K",
        compactionAtPercent: 80,
      })
    ).toThrow(/not both/);
    expect(() =>
      resolveCompactionThreshold({ model: "google/gemini", contextWindow: 128_000, compactionAt: "256K" })
    ).toThrow(/exceeds context window/);
    expect(resolveCompactionThreshold({ model: "google/gemini", contextWindow: 200_000 })).toEqual({
      contextWindow: 200_000,
      triggerTokens: 180_000,
      source: "default",
    });
    expect(resolveCompactionThreshold({ model: "google/gemini", contextWindow: 200_000, compactionAt: "128K" })).toEqual({
      contextWindow: 200_000,
      triggerTokens: 128_000,
      source: "compaction_at",
    });
    expect(
      resolveCompactionThreshold({ model: "google/gemini", contextWindow: 200_000, compactionAtPercent: 60 })
    ).toEqual({
      contextWindow: 200_000,
      triggerTokens: 120_000,
      source: "compaction_at_percent",
    });
  });
});
