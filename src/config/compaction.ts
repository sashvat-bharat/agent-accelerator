/**
 * Compaction threshold parsing and validation shared by `setModels()`, `setConfigs()`, and `Agent`.
 * Pure functions: no state, no disk access.
 */
import { ConfigError } from "../types/errors.ts";

/** Default compaction trigger percentage when neither `compaction_at_percent` nor `compaction_at` is set. */
export const DEFAULT_COMPACTION_PERCENT = 90;

/** Minimum allowed `compaction_at_percent`. */
export const MIN_COMPACTION_PERCENT = 10;

/** Maximum allowed `compaction_at_percent`. */
export const MAX_COMPACTION_PERCENT = 95;

const TOKEN_SHORTHAND = /^(\d+(?:\.\d+)?)\s*([kKmM])$/;

/** Resolved compaction rule for one model run. */
export interface ResolvedCompaction {
  readonly contextWindow: number;
  readonly triggerTokens: number;
  readonly source: "compaction_at" | "compaction_at_percent" | "default";
}

/** Validates a `compaction_at_percent` value (10–95); returns the number or throws `ConfigError`. */
export function checkCompactionPercent(raw: unknown, where = "compaction_at_percent"): number {
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    raw < MIN_COMPACTION_PERCENT ||
    raw > MAX_COMPACTION_PERCENT
  ) {
    throw new ConfigError(
      `[Agent Accelerator] Invalid ${where} ${JSON.stringify(raw)}: expected a number between ${MIN_COMPACTION_PERCENT} and ${MAX_COMPACTION_PERCENT}.`
    );
  }
  return raw;
}

/** Parses a `compaction_at` token count (`128000`, `"128K"`, `"256k"`, `"1M"`); returns a positive integer or throws `ConfigError`. */
export function parseCompactionTokens(raw: unknown, where = "compaction_at"): number {
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw <= 0) {
      throw new ConfigError(
        `[Agent Accelerator] Invalid ${where} ${JSON.stringify(raw)}: expected a positive whole number of tokens.`
      );
    }
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n) && n > 0) return n;
    }
    const m = TOKEN_SHORTHAND.exec(trimmed);
    if (m) {
      const value = Number(m[1]);
      const unit = m[2]?.toLowerCase();
      const mult = unit === "m" ? 1_000_000 : 1_000;
      const tokens = Math.round(value * mult);
      if (Number.isSafeInteger(tokens) && tokens > 0) return tokens;
    }
  }
  throw new ConfigError(
    `[Agent Accelerator] Invalid ${where} ${JSON.stringify(raw)}: expected a positive integer (e.g. 128000) or shorthand string (e.g. "128K", "1M").`
  );
}

/** Validates a `context_window` override (positive integer tokens); returns it or throws `ConfigError`. */
export function checkContextWindow(raw: unknown, where = "context_window"): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    throw new ConfigError(
      `[Agent Accelerator] Invalid ${where} ${JSON.stringify(raw)}: expected a positive whole number of tokens.`
    );
  }
  return raw;
}

/** Strictly resolves the compaction trigger token count; requires a known `contextWindow` and forbids setting both thresholds. */
export function resolveCompactionThreshold(opts: {
  model: string;
  contextWindow: number | undefined;
  compactionAt?: number | string;
  compactionAtPercent?: number;
}): ResolvedCompaction {
  if (opts.contextWindow === undefined || !Number.isFinite(opts.contextWindow) || opts.contextWindow <= 0) {
    throw new ConfigError(
      `[Agent Accelerator] Cannot run model "${opts.model}": context window length is unknown. Set context_window in setModels(), registerModel(), or AgentConfig.contextWindow.`
    );
  }
  const windowTokens = Math.floor(opts.contextWindow);
  const hasAt = opts.compactionAt !== undefined;
  const hasPct = opts.compactionAtPercent !== undefined;
  if (hasAt && hasPct) {
    throw new ConfigError(
      `[Agent Accelerator] Invalid compaction config for "${opts.model}": set either compaction_at or compaction_at_percent, not both.`
    );
  }
  if (hasAt) {
    const tokens = parseCompactionTokens(opts.compactionAt, `compaction_at for "${opts.model}"`);
    if (tokens > windowTokens) {
      throw new ConfigError(
        `[Agent Accelerator] Invalid compaction_at (${tokens}) for "${opts.model}": exceeds context window (${windowTokens}).`
      );
    }
    return { contextWindow: windowTokens, triggerTokens: tokens, source: "compaction_at" };
  }
  if (hasPct) {
    const pct = checkCompactionPercent(opts.compactionAtPercent, `compaction_at_percent for "${opts.model}"`);
    return {
      contextWindow: windowTokens,
      triggerTokens: Math.max(1, Math.floor((windowTokens * pct) / 100)),
      source: "compaction_at_percent",
    };
  }
  return {
    contextWindow: windowTokens,
    triggerTokens: Math.max(1, Math.floor((windowTokens * DEFAULT_COMPACTION_PERCENT) / 100)),
    source: "default",
  };
}
