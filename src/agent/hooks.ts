/**
 * The hooks of an Agent (`AgentConfig.hooks`): the check done at construction and the two hooks the loops call
 * (`beforeRequest`, `onYield`). The two tool hooks (`beforeTool`, `afterTool`) run inside the executor.
 */
import type { AgentHooks, HookContext } from "../types/agent.ts";
import type { ContentPart, Message } from "../types/message.ts";
import { ConfigError, abortErrorFor } from "../types/errors.ts";
import { raceAbort } from "../utils/abort.ts";
import { telemetryBus } from "../telemetry.ts";
import { getModelFromCatalog } from "../models/catalog.ts";
import { findInvalidMessage } from "../session/store.ts";

const HOOK_NAMES = ["beforeTool", "afterTool", "beforeRequest", "onYield"] as const;

/** Checks `AgentConfig.hooks` (an object whose known keys are functions; an unknown key is a `ConfigError`) and returns a copy, or undefined when there are no hooks. */
export function resolveHooks(raw: unknown): AgentHooks | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw))
    throw new ConfigError(
      `[Agent Accelerator] Invalid hooks: expected an object like { beforeTool, afterTool, beforeRequest, onYield }.`
    );
  const out: Record<string, unknown> = {};
  for (const [key, fn] of Object.entries(raw)) {
    if (!(HOOK_NAMES as readonly string[]).includes(key))
      throw new ConfigError(`[Agent Accelerator] Unknown hook "${key}". Valid hooks: ${HOOK_NAMES.join(", ")}.`);
    if (fn === undefined) continue;
    if (typeof fn !== "function")
      throw new ConfigError(`[Agent Accelerator] Invalid hook "${key}": expected a function.`);
    out[key] = fn;
  }
  return Object.keys(out).length > 0 ? (out as AgentHooks) : undefined;
}

/** The context a hook gets for a model turn of a loop, with how full the conversation's context is (the last request's input tokens and the model's window). */
export function hookContext(
  config: {
    agentName?: string;
    runOptions?: { sessionId?: string };
    options?: { sessionId?: string };
    context?: { lastInputTokens?: number };
    provider?: { id: string };
    modelId?: string;
  },
  signal: AbortSignal | undefined,
  turn: number
): HookContext {
  const inputTokens = config.context?.lastInputTokens;
  const contextWindow =
    config.provider && config.modelId
      ? getModelFromCatalog(config.provider.id, config.modelId)?.contextWindow
      : undefined;
  return {
    agentName: config.agentName,
    sessionId: config.runOptions?.sessionId || config.options?.sessionId,
    signal,
    turn,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

// The abort a run fails with when it stops while one of these hooks is still working.
function stoppedWaiting(ctx: HookContext): Error {
  return ctx.signal ? abortErrorFor(ctx.signal, "Aborted while a hook was running") : new Error("Aborted");
}

/** Runs `beforeRequest` on a shallow copy of the history: the system prompt to send, the hook's own `messages` for this turn (unset = the history), and a checked `history` that should replace the saved one. */
export async function applyBeforeRequest(
  hooks: AgentHooks | undefined,
  ctx: HookContext,
  context: { systemPrompt?: string; messages: Message[] }
): Promise<{ systemPrompt?: string; messages?: Message[]; history?: Message[] }> {
  if (!hooks?.beforeRequest) return { systemPrompt: context.systemPrompt };
  const decision = await raceAbort(Promise.resolve(hooks.beforeRequest([...context.messages], ctx)), ctx.signal, () =>
    stoppedWaiting(ctx)
  );
  if (!decision) return { systemPrompt: context.systemPrompt };
  if (decision.messages !== undefined && !Array.isArray(decision.messages))
    throw new ConfigError("[Agent Accelerator] The beforeRequest hook must return { messages: Message[] } (an array).");
  if (decision.systemPrompt !== undefined && typeof decision.systemPrompt !== "string")
    throw new ConfigError("[Agent Accelerator] The beforeRequest hook returned a systemPrompt that is not a string.");
  if (decision.history !== undefined) {
    const bad = Array.isArray(decision.history) ? findInvalidMessage(decision.history) : 0;
    if (bad !== -1)
      throw new ConfigError(
        Array.isArray(decision.history)
          ? `[Agent Accelerator] The beforeRequest hook returned a history whose message ${bad} is not a valid message.`
          : "[Agent Accelerator] The beforeRequest hook must return { history: Message[] } (an array)."
      );
  }
  return {
    systemPrompt: decision.systemPrompt ?? context.systemPrompt,
    ...(decision.messages ? { messages: decision.messages } : {}),
    ...(decision.history ? { history: decision.history } : {}),
  };
}

/** Runs `onYield` after a final answer: the user message to go on with, or undefined to end the run. */
export async function applyOnYield(
  hooks: AgentHooks | undefined,
  ctx: HookContext,
  turn: { text: string; thinking?: string; turns: number }
): Promise<string | ContentPart[] | undefined> {
  if (!hooks?.onYield) return undefined;
  const decision = await raceAbort(Promise.resolve(hooks.onYield(turn, ctx)), ctx.signal, () => stoppedWaiting(ctx));
  if (!decision || decision.continue === undefined) return undefined;
  const next = decision.continue;
  if (!(typeof next === "string" ? next.trim() : Array.isArray(next) && next.length > 0))
    throw new ConfigError("[Agent Accelerator] The onYield hook must return { continue } with a non-empty message.");
  telemetryBus.emit({
    code: "agent.yield_continued",
    message: `[Agent Accelerator] onYield continued the run after turn ${turn.turns}.`,
    data: { agentName: ctx.agentName, sessionId: ctx.sessionId, turns: turn.turns },
  });
  return next;
}
