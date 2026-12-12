import type { SubAgentExecutionMetadata } from "../types/response.ts";

/** Background launch or steer metadata propagated from delegation tools to tool/loop timing traces. */
export interface SubagentBackgroundRef {
  taskId: string;
  workerId: string;
  workerName: string;
  status: "running" | "steered" | "completed" | "failed";
}

/**
 * Module-private brand proving a tool result was produced by the SDK's own
 * delegation tools (`agentToTool` / the `subagents` tool). Symbols cannot be
 * forged by JSON a tool fetched from the web, so only branded results get
 * their `_subagentMetadata` trusted (usage/cost rolled up, XML shown to the
 * model).
 */
const SUBAGENT_RESULT_BRAND: unique symbol = Symbol("agent-accelerator.subagent-result") as never;

/** Branded envelope returned by delegation tools. */
interface SubagentResult {
  xml: string;
  _subagentMetadata: SubAgentExecutionMetadata[];
  /** Background task link attached when a delegation call launches or steers a worker. */
  _background?: SubagentBackgroundRef;
  /** The call failed: the executor reports the result with `isError: true`. */
  isError?: true;
  toString(): string;
  readonly [SUBAGENT_RESULT_BRAND]: true;
}

/** Wraps worker output + metadata in the branded envelope; `isError` marks a call that failed and `background` links timing traces. */
export function makeSubagentResult(
  xml: string,
  metas: SubAgentExecutionMetadata[],
  isError = false,
  background?: SubagentBackgroundRef
): SubagentResult {
  return {
    xml,
    _subagentMetadata: metas,
    ...(background ? { _background: background } : {}),
    ...(isError ? { isError: true as const } : {}),
    toString() {
      return xml;
    },
    [SUBAGENT_RESULT_BRAND]: true,
  };
}

/** True only for envelopes created by {@link makeSubagentResult}. */
export function isSubagentResult(value: unknown): value is SubagentResult {
  return !!value && typeof value === "object" && (value as Record<symbol, unknown>)[SUBAGENT_RESULT_BRAND] === true;
}

// A finite number >= 0, else 0; in: normalizeSubagentMetadata, out: a safe usage count.
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/**
 * Defensive copy of worker metadata: guarantees the fields the loop reads
 * (`usage` numbers, string `provider`/`model`) exist, so one malformed entry
 * can never crash a run.
 */
export function normalizeSubagentMetadata(metas: unknown): SubAgentExecutionMetadata[] {
  if (!Array.isArray(metas)) return [];
  const out: SubAgentExecutionMetadata[] = [];
  for (const raw of metas) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    const u = (m.usage && typeof m.usage === "object" ? m.usage : {}) as Record<string, unknown>;
    const usage = {
      ...u,
      inputTokens: num(u.inputTokens),
      outputTokens: num(u.outputTokens),
      totalTokens: num(u.totalTokens),
    };
    out.push({
      // why: `m` is untrusted worker metadata; the fields the loop reads are rebuilt and checked right below.
      ...(m as unknown as SubAgentExecutionMetadata),
      model: typeof m.model === "string" ? m.model : "unknown",
      provider: typeof m.provider === "string" ? m.provider : "unknown",
      usage,
    });
  }
  return out;
}
