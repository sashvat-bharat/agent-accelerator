import { describe, it, expect } from "bun:test";
import {
  checkCompactionPercent,
  checkContextWindow,
  parseCompactionTokens,
  resolveCompactionThreshold,
} from "../src/config/compaction.ts";
import {
  chosenCompactionModel,
  getModelCompactionConfig,
  parseModels,
  resetModels,
  setModels,
} from "../src/config/models.ts";
import { resetConfigs, setConfigs } from "../src/config/settings.ts";
import { Agent } from "../src/index.ts";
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

describe("setModels compaction fields", () => {
  it("accepts default.compaction_model and per-model compaction object entries", () => {
    try {
      setModels({
        default: {
          model: "google/gemini-4-neon",
          sub_agent_model: "google/gemini-4-helium",
          compaction_model: "google/gemini-4-carbon",
        },
        providers: {
          google: {
            models: [
              { id: "gemini-4-neon", compaction_at: "256K", context_window: 1_048_576 },
              { id: "gemini-4-helium", compaction_at_percent: 80 },
              "gemini-4-carbon",
            ],
          },
        },
      });
      expect(chosenCompactionModel()).toBe("google/gemini-4-carbon");
      expect(getModelCompactionConfig("google/gemini-4-neon")).toEqual({
        compactionAt: 256_000,
        contextWindow: 1_048_576,
      });
      expect(getModelCompactionConfig("google/gemini-4-helium")).toEqual({
        compactionAtPercent: 80,
      });
    } finally {
      resetModels();
    }
  });

  it("rejects unknown compaction_model, both thresholds on one entry, and compaction_at > context_window", () => {
    expect(() =>
      parseModels({
        default: {
          model: "google/a",
          sub_agent_model: "google/a",
          compaction_model: "google/missing",
        },
        providers: { google: { models: ["a"] } },
      })
    ).toThrow(/compaction_model/);
    expect(() =>
      parseModels({
        default: { model: "google/a", sub_agent_model: "google/a" },
        providers: { google: { models: [{ id: "a", compaction_at: 1000, compaction_at_percent: 80 }] } },
      })
    ).toThrow(/not both/);
    expect(() =>
      parseModels({
        default: { model: "google/a", sub_agent_model: "google/a" },
        providers: { google: { models: [{ id: "a", compaction_at: "256K", context_window: 128_000 }] } },
      })
    ).toThrow(/exceeds context_window/);
  });
});

describe("compaction settings and Agent resolution precedence", () => {
  it("resolves Agent option > configs.json setting > setModels entry > 90% default", () => {
    try {
      setModels({
        default: { model: "google/m1", sub_agent_model: "google/m1" },
        providers: {
          google: { models: [{ id: "m1", compaction_at_percent: 70, context_window: 200_000 }] },
        },
      });
      const base = new Agent({ model: "google/m1", apiKey: "k" });
      expect(base.resolveCompactionThreshold()).toEqual({
        contextWindow: 200_000,
        triggerTokens: 140_000,
        source: "compaction_at_percent",
      });
      setConfigs({
        values: { compaction_at: { "google/m1": "100K" } },
        editable: ["compaction_at", "compaction_at_percent"],
      });
      expect(base.resolveCompactionThreshold()).toEqual({
        contextWindow: 200_000,
        triggerTokens: 100_000,
        source: "compaction_at",
      });
      const override = new Agent({ model: "google/m1", apiKey: "k", compactionAtPercent: 50 });
      expect(override.resolveCompactionThreshold()).toEqual({
        contextWindow: 200_000,
        triggerTokens: 100_000,
        source: "compaction_at_percent",
      });
      expect(
        () => new Agent({ model: "google/m1", apiKey: "k", compactionAt: "100K", compactionAtPercent: 50 })
      ).toThrow(/not both/);
    } finally {
      resetConfigs();
      resetModels();
    }
  });
});
