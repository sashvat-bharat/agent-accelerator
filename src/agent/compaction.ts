/**
 * Durable in-session KV-cache-preserving auto-compaction.
 * Runs between turns (never between a tool call and its result) by appending the compaction prompt to a shallow
 * copy of the active request messages, writing a `summary: { upTo, text, at }` breakpoint, and resetting live
 * provider chain/routing state so the next turn builds a fresh, small KV cache.
 */
import type { ResolvedCompaction } from "../config/compaction.ts";
import { DEFAULT_PROMPTS } from "../prompts/prompts.ts";
import { clearSessionRouting } from "../providers.ts";
import { clearInteractionChains } from "../providers/google.ts";
import { telemetryBus } from "../telemetry.ts";
import type { Message } from "../types/message.ts";
import type { ModelSpec, Provider, ProviderRequestOptions } from "../types/model.ts";
import type { TokenUsage } from "../types/core.ts";
import type { AgentContext } from "./context.ts";
import { withProviderSlot } from "./governor.ts";

/** Provider + model target used to execute a compaction turn. */
export interface CompactionTarget {
  provider: Provider;
  modelId: string;
  spec?: ModelSpec;
  options: ProviderRequestOptions;
  /** True when targeting the agent's own model and live provider chain (KV cache hit). */
  sameModel: boolean;
}

/** Input passed to {@link runCompactionTurn}. */
export interface CompactionCallInput {
  context: AgentContext;
  target: CompactionTarget;
  promptText?: string;
  signal?: AbortSignal;
  stateKey?: string;
  sessionId?: string;
  agentName?: string;
  onUsage?: (usage: TokenUsage, spec: ModelSpec | undefined) => void;
  onPersist?: () => void;
}

/** Outcome of a completed compaction turn. */
export interface CompactionOutcome {
  upTo: number;
  text: string;
  at: number;
}

const CONTEXT_TOO_LONG_RE =
  /context(?:_|\s+)?(?:length|window|limit)|maximum context|too many tokens|prompt is too long|input(?: is)? too long|token limit exceeded|exceeds? (?:the )?(?:max(?:imum)? )?(?:context|token)/i;

/** Returns true when a provider error indicates the request exceeded the model's context length. */
export function isContextTooLongError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: unknown; code?: unknown; message?: unknown };
  const msg = typeof e.message === "string" ? e.message : "";
  const code = typeof e.code === "string" ? e.code : "";
  if (code === "context_length_exceeded" || code === "prompt_too_long") return true;
  if (e.status === 413 && CONTEXT_TOO_LONG_RE.test(msg)) return true;
  return (e.status === 400 || e.status === undefined) && CONTEXT_TOO_LONG_RE.test(msg);
}

/** Returns true when the last measured input tokens reached the compaction threshold and new messages exist to compact. */
export function shouldCompactContext(
  context: AgentContext,
  resolved: ResolvedCompaction | undefined
): boolean {
  if (!resolved) return false;
  const inputTokens = context.lastInputTokens;
  if (typeof inputTokens !== "number" || !Number.isFinite(inputTokens)) return false;
  if (inputTokens < resolved.triggerTokens) return false;
  return context.messages.length > (context.summary?.upTo ?? 0);
}

// Clears live provider chain and routing state for one session key; in: runCompactionTurn, out: fresh next-turn chain.
function resetLiveProviderState(key: string | undefined): void {
  if (!key) return;
  try {
    clearInteractionChains(key);
  } catch {
    // why: clearing provider state is best effort; stale pointers expire on their own.
  }
  try {
    clearSessionRouting(key);
  } catch {
    // why: clearing provider state is best effort; stale routing entries are harmless.
  }
}

/**
 * Runs one in-session compaction turn without mutating `context.messages` (crash-safe: a crash before writing the
 * breakpoint leaves no orphaned compaction prompt). Preserves the live chain during compaction to hit the hot KV
 * cache, then saves `context.summary`, resets the live provider chain, and persists immediately.
 */
export async function runCompactionTurn(input: CompactionCallInput): Promise<CompactionOutcome | undefined> {
  const { context, target } = input;
  const upTo = context.messages.length;
  const prevUpTo = context.summary?.upTo ?? 0;
  if (upTo === 0 || upTo <= prevUpTo) return undefined;

  const instruction = input.promptText ?? DEFAULT_PROMPTS.compaction;
  const compactionMessages: Message[] = [...context.messagesForRequest(), { role: "user", content: instruction }];
  const callOptions: ProviderRequestOptions = {
    ...target.options,
    tools: [],
    toolChoice: "none",
    output: undefined,
    signal: input.signal,
  };

  const reply = await withProviderSlot(target.provider.id, input.signal, () =>
    target.provider.generate(
      target.modelId,
      {
        systemPrompt: context.systemPrompt,
        messages: compactionMessages,
      },
      callOptions
    )
  );

  if (reply.usage) {
    input.onUsage?.(reply.usage, target.spec);
  }

  const text = (reply.text ?? "").trim();
  if (!text) return undefined;

  const at = Date.now();
  context.summary = { upTo, text, at };
  // Reset live input counter so the next turn measures against the new small context, not the pre-compaction size.
  context.lastInputTokens = undefined;

  // Drop Google previous_interaction_id and routing state so the next turn starts a fresh small KV cache.
  resetLiveProviderState(input.stateKey ?? target.options.stateKey ?? target.options.sessionId);
  input.onPersist?.();

  try {
    telemetryBus.emitWarning(
      "context.compacted",
      `[Agent Accelerator] Compacted ${upTo} message(s) using ${target.provider.id}/${target.modelId}${target.sameModel ? " (in-session KV cache)" : ""}.`,
      {
        sessionId: input.sessionId,
        agentName: input.agentName,
        upTo,
        previousUpTo: prevUpTo,
        model: `${target.provider.id}/${target.modelId}`,
        sameModel: target.sameModel,
        inputTokens: reply.usage?.inputTokens,
        outputTokens: reply.usage?.outputTokens,
      }
    );
  } catch {
    // why: telemetry is observability only and must never fail compaction.
  }

  return { upTo, text, at };
}
