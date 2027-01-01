/**
 * Conversation history + telemetry persistence for Agent Accelerator:
 *
 * ```ts
 * import { Agent, loadSessionFile, saveSessionFile, SessionTelemetry } from "agent-accelerator";
 * const saved = loadSessionFile(".session.json");
 * const telemetry = SessionTelemetry.fromSaved(saved);
 * const agent = new Agent({ model: saved?.model ?? MODEL, sessionId: saved?.sessionId, ... });
 * if (saved) agent.importSession(saved);
 * const res = await agent.run(q);
 * telemetry.add(res.usage, agent.modelStringOrSpec as string);
 * saveSessionFile(".session.json", agent, telemetry);
 * ```
 *
 * For binary media (images, audio, video, files as bytes / data URLs /
 * base64), prefer session folders — `saveSessionDir("sessions", agent,
 * telemetry)` writes `sessions/<sessionId>/{session.json, media/*}` with
 * parts rewritten to relative `media/…` paths, and
 * `loadSessionDir(dir)` resolves them back.
 */
import * as fs from "node:fs";
import { beforeFirst } from "../utils/text.ts";
import { mediaKeyOf, type MediaKey } from "../utils/media-part.ts";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { Message, ContentPart } from "../types/message.ts";
import { CACHE_OPTIONS, type TokenUsage, type CacheOption, type ServiceTier } from "../types/core.ts";
import type { ModelSpec } from "../types/model.ts";
import type { AgentResponse } from "../types/response.ts";
import { base64ToBytes, bytesToBase64, looksLikeBase64 } from "../utils/base64.ts";
import { getModelFromCatalog } from "../models/catalog.ts";
import type { SubAgentStep } from "../types/response.ts";
import { SecurityPolicyError, SessionLoadError, ValidationError } from "../types/errors.ts";
import { createSessionId } from "../utils/session.ts";
import { writeFileDurable, readWithBackup } from "../utils/durable.ts";
import { loadSubAgentTraces, saveSubAgentTracesToDir } from "./subagents.ts";
import { readFixedUsage, type UsageNode, type UsageTotals } from "./usage.ts";
import { readRunTiming, readTurnTiming, readWorkTiming, summarizeRunTiming } from "./timing.ts";
import type { RunTimingTrace } from "../types/timing.ts";
import { canonicalProvider } from "../utils/provider-name.ts";
import { isRecord } from "../utils/guards.ts";
import { telemetryBus } from "../telemetry.ts";

/** Cumulative per-session token + cost totals (JSON-safe). */
export interface SessionTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  /** The cost of the turns whose cost is known, in USD. */
  cost: number;
  /** Turns whose cost is unknown (a model without catalog prices): they are not in `cost`. Missing in totals saved before 0.9.9. */
  unpricedTurns?: number;
}

/** Persisted per-worker trace inside the same session file (dedicated section). */
export interface PersistedSubAgentTrace {
  trackingId: string;
  name: string;
  sessionId?: string;
  parentSessionId?: string;
  status: "running" | "done" | "error";
  task: string;
  role?: string;
  model?: string;
  provider?: string;
  turns: number;
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
  steps: SubAgentStep[];
  text?: string;
  error?: string;
}

/** How a run ended; a run with no ending was cut off (a crash). `abandoned` = a newer run started instead of resuming it. */
export type SessionRunEnd = "done" | "failed" | "aborted" | "stopped" | "abandoned";

/** Where one run began: `i` is the index of its user message in `messages` (turn boundaries for later phases). */
export interface SessionRunMark {
  id: string;
  i: number;
  at: number;
  /** Unset while the run is active or when it was cut off. */
  end?: SessionRunEnd;
  /** Timing trace for this run (turns completed so far during a run, or the finalized trace once ended). */
  timing?: RunTimingTrace;
}

/** The result of a tool call that finished, saved the moment it finished so a crash never repeats it. */
export interface SessionToolRecord {
  id: string;
  name: string;
  result: unknown;
  isError?: boolean;
  /** The tool ended the run with `ctx.stop`. */
  stopped?: boolean;
  /** Media the tool returned (inline data URLs). */
  parts?: ContentPart[];
}

/** A prompt that was waiting when the process stopped (its options other than `additionalContext` are not saved). */
export interface SessionPendingPrompt {
  prompt: string | ContentPart[];
  additionalContext?: string;
}

/** Steers not yet injected into the active run, and queued follow-ups, as last journaled. */
export interface SessionPending {
  steer: SessionPendingPrompt[];
  queue: SessionPendingPrompt[];
}

/** A compaction breakpoint stored in `session.json` (`version: 1`): summarizes `messages.slice(0, upTo)` without deleting them. */
export interface SessionSummary {
  /** Exclusive message index covered by `text` (next requests send `[summary, ...messages.slice(upTo)]`). */
  upTo: number;
  /** The generated compaction summary text. */
  text: string;
  /** Wall-clock epoch ms when this compaction breakpoint was written. */
  at: number;
}

/** Single-file session snapshot (v1). Written as one JSON object. */
export interface PersistedAgentSession {
  version: 1;
  sessionId: string;
  model: string;
  subagentModel?: string;
  /** The agent's reasoning level when it was saved. */
  thinking?: string;
  cache?: CacheOption;
  systemPrompt?: string;
  messages: Message[];
  totals?: SessionTotals;
  /** Parent session this snapshot was spawned from, when applicable. */
  parentSessionId?: string;
  /** Dedicated sub-agent traces, keyed by worker TrackingID (32-char hex). */
  subagents?: Record<string, PersistedSubAgentTrace>;
  /** Written with a journal (dir mode): only a `journal.ndjson` whose header names this id belongs to this snapshot. */
  epoch?: string;
  /** Where each run began, oldest first. */
  runs?: SessionRunMark[];
  /** What this agent spent on its own model calls (see `usage.ts`); the journal keeps it current with `usage` records. */
  usage?: UsageTotals;
  /** What this agent's fixed workers (`subagents: [...]`) spent through their per-call copies, and the workers those copies started, as a usage tree; the journal keeps it current with `fixed` records. */
  fixedUsage?: UsageNode[];
  /** Read from the journal only (never in `session.json`): prompts that were still waiting. */
  pending?: SessionPending;
  /** Read from the journal only: results of tool calls finished in the current run (used to resume without repeating them). */
  tools?: SessionToolRecord[];
  /** Optional compaction breakpoint summarizing `messages[0..upTo)` without removing history from disk. */
  summary?: SessionSummary;
}

/** Zeroed cumulative session totals; in: SessionTelemetry, out: a SessionTotals. */
export function emptyTotals(): SessionTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0, unpricedTurns: 0 };
}

// A finite non-negative number, else 0; in: telemetry and formatting, out: a safe number.
function toNumber(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n);
  return Number.isFinite(v) && v >= 0 ? v : 0;
}

/** The providers whose models the catalog lists by their own ids: a bare id is looked up there. */
const FIRST_CLASS_PROVIDERS = ["google", "openai", "anthropic", "openrouter"];

/** Best-effort model resolution without importing the registry (avoids cycles). */
function specFor(modelStr: string): ReturnType<typeof getModelFromCatalog> {
  try {
    const raw = String(modelStr ?? "").trim();
    if (!raw) return undefined;
    if (raw.includes("/")) {
      const [prefix = "", ...rest] = raw.split("/");
      const id = rest.join("/");
      const provider = canonicalProvider(prefix); // `Gemini/x` and `ANTHROPIC/x` name the first-class providers
      const known = getModelFromCatalog(provider, id) || getModelFromCatalog(prefix, id);
      if (known) return known;
      // A bare-id global search is only meaningful for first-class prefixes: a
      // custom endpoint's model must not borrow an unrelated model's price.
      return FIRST_CLASS_PROVIDERS.includes(provider) ? getModelFromCatalog(id, id) : undefined;
    }
    for (const provider of FIRST_CLASS_PROVIDERS) {
      const known = getModelFromCatalog(provider, raw);
      if (known) return known;
    }
    return getModelFromCatalog(raw, raw);
  } catch {
    return undefined;
  }
}

/** Context window for telemetry display; undefined when the model is unknown (shown as unknown, never a guess). */
export function getSessionContextWindow(modelStr: string): number | undefined {
  try {
    const spec = specFor(modelStr);
    if (spec?.contextWindow) return spec.contextWindow;
  } catch {
    // why: a catalog problem makes the model "unknown", and this call goes ahead.
  }
  return undefined;
}

/** Turn cost in USD with the one cost model (`priceUsage`, as `usageReport()`): the cost the SDK or the provider put on the usage (a reported 0 is a known zero), else the catalog price; undefined when unknown, never a made-up 0. */
export function computeSessionTurnCost(usage: TokenUsage, modelStr: string): number | undefined {
  try {
    return priceUsage(usage, specFor(modelStr))?.totalCost;
  } catch {
    // why: cost is observability-only — pricing failures must never break turns; the cost is unknown.
    return undefined;
  }
}

/** The running total cost for display: the known cost, plus `+ unknown` when some turns have no price (`cost unknown` when none has). */
function formatTotalCost(totals: SessionTotals): string {
  const unpriced = toNumber(totals.unpricedTurns);
  if (unpriced === 0) return formatSessionCost(totals.cost);
  return totals.cost > 0 ? `${formatSessionCost(totals.cost)} + unknown` : "cost unknown";
}

/** Compact token count (`1.2k`, `3.4M`); in: the status bar, out: a string. */
export function formatSessionTokens(n: number): string {
  const v = toNumber(n);
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return `${Math.floor(v)}`;
}

/** Cost with precision that fits its size (`$0.0042`); in: the status bar and banner, out: a string. */
export function formatSessionCost(c?: number): string {
  if (!c || c <= 0) return "$0.00";
  if (c < 0.0001) return `$${c.toFixed(6)}`;
  if (c < 0.01) return `$${c.toFixed(4)}`;
  if (c < 1.0) return `$${c.toFixed(3)}`;
  return `$${c.toFixed(2)}`;
}

/**
 * Cumulative usage tracker for one chat session.
 *
 * @example `const t = SessionTelemetry.fromSaved(saved); t.add(res.usage, model);`
 */
export class SessionTelemetry {
  totals: SessionTotals;

  constructor(totals?: SessionTotals | null) {
    this.totals = {
      input: toNumber(totals?.input),
      output: toNumber(totals?.output),
      cacheRead: toNumber(totals?.cacheRead),
      cacheWrite: toNumber(totals?.cacheWrite),
      reasoning: toNumber(totals?.reasoning),
      cost: toNumber(totals?.cost),
      unpricedTurns: toNumber(totals?.unpricedTurns),
    };
  }

  /** Restores totals from a loaded session (`saved.totals`); none = a fresh telemetry. */
  static fromSaved(saved?: Pick<PersistedAgentSession, "totals"> | null): SessionTelemetry {
    return new SessionTelemetry(saved?.totals);
  }

  /** Adds one turn's usage; returns the turn cost in USD, or undefined when it is unknown (then `totals.unpricedTurns` counts the turn and `totals.cost` leaves it out). */
  add(usage: TokenUsage, modelStr: string): number | undefined {
    this.totals.input += usage.inputTokens ?? 0;
    this.totals.output += usage.outputTokens ?? 0;
    this.totals.cacheRead += usage.cachedTokens ?? usage.cacheReadTokens ?? 0;
    this.totals.cacheWrite += usage.cacheWriteTokens ?? 0;
    this.totals.reasoning += usage.thinkingTokens ?? 0;
    const turnCost = computeSessionTurnCost(usage, modelStr);
    if (turnCost === undefined) this.totals.unpricedTurns = toNumber(this.totals.unpricedTurns) + 1;
    else this.totals.cost += turnCost;
    return turnCost;
  }

  // Zeroes the totals; in: callers starting a fresh session, out: this.totals.
  reset(): void {
    this.totals = emptyTotals();
  }

  // A copy of the totals for saving; in: buildSessionData/JSON.stringify, out: a SessionTotals.
  toJSON(): SessionTotals {
    return { ...this.totals };
  }

  /** Per-turn cache-hit % (0-100) for one usage snapshot. */
  turnHitRate(usage: TokenUsage): number {
    const input = usage.inputTokens ?? 0;
    if (input <= 0) return 0;
    const cr = usage.cachedTokens ?? usage.cacheReadTokens ?? 0;
    return Math.min(100, Math.max(0, (cr / input) * 100));
  }

  /** Session-total cache-hit % (0-100) across all added turns. */
  totalHitRate(): number {
    if (this.totals.input <= 0) return 0;
    return Math.min(100, Math.max(0, (this.totals.cacheRead / this.totals.input) * 100));
  }

  /**
   * One-line status bar with BOTH turn and session hit rates (a chat status line).
   * Shows per-turn tokens + `turn-CH%`, session totals + `total-CH%`, cost, context %.
   * `thinking` is the level label (default `none`).
   */
  formatBar(res: AgentResponse, opts?: { model?: string; thinking?: string }): string {
    const inTok = res.usage.inputTokens ?? 0;
    const outTok = res.usage.outputTokens ?? 0;
    const crTok = res.usage.cachedTokens ?? res.usage.cacheReadTokens ?? 0;
    const cwTurnTok = res.usage.cacheWriteTokens ?? 0;
    const turnRate = this.turnHitRate(res.usage).toFixed(1);
    const totalRate = this.totalHitRate().toFixed(1);
    const cwTurnLabel = cwTurnTok > 0 ? ` CW${formatSessionTokens(cwTurnTok)}` : "";
    const totCW = this.totals.cacheWrite;
    const totCWLabel = totCW > 0 ? ` CW${formatSessionTokens(totCW)}` : "";
    const modelStr = opts?.model ?? `${res.provider}/${res.model}`;
    const window = getSessionContextWindow(modelStr);
    const usedTokens = inTok + outTok;
    // An unknown model's window is not guessed: the share of it is shown as unknown.
    const context =
      window !== undefined && window > 0
        ? `${((usedTokens / window) * 100).toFixed(1)}%/${formatSessionTokens(window)}`
        : "context unknown";
    const turnCost = computeSessionTurnCost(res.usage, modelStr);
    const costDelta = turnCost === undefined ? " (+unknown)" : turnCost > 0 ? ` (+${formatSessionCost(turnCost)})` : "";
    const level = opts?.thinking ?? "none";
    return `\x1b[35m↑${formatSessionTokens(inTok)} ↓${formatSessionTokens(outTok)} CR${formatSessionTokens(crTok)}${cwTurnLabel} turn-CH${turnRate}% | ↑${formatSessionTokens(this.totals.input)} ↓${formatSessionTokens(this.totals.output)} CR${formatSessionTokens(this.totals.cacheRead)}${totCWLabel} total-CH${totalRate}% ${formatTotalCost(this.totals)}${costDelta} ${context} • ${res.provider}/${res.model} • ${level} ${res.durationMs}ms ${res.finishReason ?? "STOP"}\x1b[0m`;
  }
}

/**
 * Startup banner for the chat CLI: distinguishes resumed vs fresh sessions
 * and surfaces the session-total hit rate immediately on resume.
 *
 * @example `console.log(formatSessionBanner(saved, telemetry, SESSION_FILE))`
 */
export function formatSessionBanner(
  saved: PersistedAgentSession | null,
  telemetry: SessionTelemetry,
  filePath: string
): string {
  const shortFile = filePath.split("/").pop() ?? filePath;
  if (saved) {
    const msgCount = saved.messages.length;
    const msgLabel = `${msgCount} message${msgCount === 1 ? "" : "s"}`;
    const modelLabel = saved.model || "unknown model";
    const levelLabel = saved.thinking ? ` • ${saved.thinking}` : "";
    const totalRate = telemetry.totalHitRate().toFixed(1);
    const costLabel = formatTotalCost(telemetry.totals);
    const shortId = (saved.sessionId ?? "").slice(0, 8);
    return `\x1b[32m↺ Previous session loaded\x1b[0m \x1b[90m• ${shortId}… (${shortFile}) • ${msgLabel} • ${modelLabel}${levelLabel} • total-CH${totalRate}% • ${costLabel} total\x1b[0m`;
  }
  return `\x1b[90mNew session • ${shortFile} (no prior history found)\x1b[0m`;
}

/** Minimal agent surface needed for persistence (avoids an Agent import cycle). */
export interface SessionAgentLike {
  sessionId: string;
  modelStringOrSpec: unknown;
  subagentModel?: unknown;
  thinkingConfig?: { level?: string };
  cache?: CacheOption;
  instructions?: string;
  parentSessionId?: unknown;
  subagentTraces?: Record<string, PersistedSubAgentTrace>;
  /** Optional compaction breakpoint saved in `session.json` and journal `meta` records. */
  summary?: SessionSummary;
  /** Run boundaries (see {@link SessionRunMark}). */
  runMarks?: SessionRunMark[];
  /** Prompts waiting in the steer inbox / follow-up queue; called by the journal on every sync. */
  pendingPrompts?: () => SessionPending;
  /** Tool calls finished in the current run (cleared when the next run starts). */
  toolRecords?: SessionToolRecord[];
  /** What this agent spent on its own model calls. */
  usageTotals?: UsageTotals;
  /** What its fixed workers' per-call copies spent (empty when it has none); called by the snapshot and the journal. */
  fixedUsage?: () => UsageNode[];
  context: { systemPrompt?: string; messages: Message[] };
}

// Slims worker traces for the snapshot (one key per tracking id, repeated final text dropped, reasoning kept); in: buildSessionData, out: the `subagents` field.
function snapshotSubagents(
  traces: Record<string, PersistedSubAgentTrace> | undefined
): Record<string, PersistedSubAgentTrace> | undefined {
  if (!traces) return undefined;
  const keys = Object.keys(traces);
  if (keys.length === 0) return undefined;
  // Key by raw TrackingID (32-hex): the live registry also holds display keys
  // (`NAME-{id}`), but the file keeps one lean key per worker.
  const byId = new Map<string, PersistedSubAgentTrace>();
  for (const k of keys) {
    const t = traces[k]!;
    if (!t || typeof t !== "object") continue;
    let id = (typeof t.trackingId === "string" && t.trackingId) || k;
    // Normalize display ids (`NAME-{32hex}`) to the raw TrackingID so the
    // live trace and its merged copy collapse to one entry.
    const tail = id.split("-").pop() ?? "";
    if (/^[0-9a-f]{32}$/.test(tail)) id = tail;
    else if (/^[0-9a-f]{32}$/.test(k)) id = k;
    if (!byId.has(id)) byId.set(id, t);
  }
  if (byId.size === 0) return undefined;
  const lean: Record<string, PersistedSubAgentTrace> = {};
  for (const [id, t] of byId) {
    // Drop assistant step text that merely repeats the final answer: the
    // step marker (turn/type/timestamp) stays, the full text lives on trace.text.
    // Reasoning is never dropped: `thinking`/`thoughtSignature` survive the
    // dedup so persisted worker steps keep their reasoning traces.
    const steps = (t.steps ?? []).map((s) => {
      if (s.type === "assistant" && typeof s.text === "string" && typeof t.text === "string" && s.text === t.text) {
        const marker: SubAgentStep = { turn: s.turn, type: s.type, timestamp: s.timestamp };
        if (typeof s.thinking === "string" && s.thinking) marker.thinking = s.thinking;
        const sig = (s as { thoughtSignature?: unknown }).thoughtSignature;
        if (typeof sig === "string" && sig) marker.thoughtSignature = sig;
        if (typeof s.isError === "boolean") marker.isError = s.isError;
        return marker;
      }
      return { ...s };
    });
    lean[id] = { ...t, steps };
  }
  try {
    return JSON.parse(JSON.stringify(lean)) as Record<string, PersistedSubAgentTrace>;
  } catch {
    return lean;
  }
}

/** Canonical JSON for deep comparison (sorted keys; safe values only). */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(",")}}`;
}

/**
 * Drops `rawArguments` from `tool_call` parts when it re-parses to the
 * stored `arguments` (pure duplicate, the common case). Divergent or
 * unparseable wire strings are kept — they carry info parsing lost.
 */
export function stripRedundantRawArguments(messages: Message[]): Message[] {
  return messages.map((m) => {
    if (!Array.isArray((m as Message).content)) return m;
    let changed = false;
    const content = (m as Message).content as ContentPart[];
    const next = content.map((part) => {
      const p = part as Extract<ContentPart, { type: "tool_call" }>;
      if (!p || p.type !== "tool_call" || typeof p.rawArguments !== "string") return part;
      try {
        const parsed: unknown = JSON.parse(p.rawArguments);
        if (stableStringify(parsed) === stableStringify(p.arguments ?? {})) {
          changed = true;
          const { rawArguments: _dropped, ...rest } = p;
          return rest;
        }
      } catch {
        // unparseable wire — keep it
      }
      return p;
    });
    return changed ? { ...m, content: next } : m;
  });
}

/**
 * Rewrites binary media (`Uint8Array` / `ArrayBuffer`) as `data:` URLs so the
 * snapshot survives JSON (a raw `Uint8Array` would serialize as
 * `{"0":137,"1":80,…}` and corrupt every later turn). Dir mode already moved
 * bytes to `media/` files, so this is a no-op there.
 */
function inlineBinaryMedia(messages: Message[]): Message[] {
  return messages.map((m) => {
    if (!Array.isArray(m.content)) return m;
    let changed = false;
    const content = (m.content as ContentPart[]).map((part) => {
      const key = mediaKeyOf(part);
      if (!key) return part;
      const value: unknown = Reflect.get(part, key);
      if (!(value instanceof Uint8Array) && !(value instanceof ArrayBuffer)) return part;
      changed = true;
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      const mimeType: unknown = Reflect.get(part, "mimeType");
      const mime = typeof mimeType === "string" && mimeType ? mimeType : "application/octet-stream";
      return { ...part, [key]: `data:${mime};base64,${bytesToBase64(bytes)}` } as ContentPart;
    });
    return changed ? { ...m, content } : m;
  });
}

/** Builds a storable snapshot from a live agent + optional telemetry. */
/** Builds the lightweight non-message/non-run metadata fields of a session snapshot; in: `buildSessionData` and `SessionJournal.metaOf`, out: metadata object. */
export function buildSessionMeta(
  agent: SessionAgentLike,
  opts?: { includeSubagents?: boolean }
): Record<string, unknown> {
  const rawModel = agent.modelStringOrSpec as string | { id?: string } | null | undefined;
  const model = typeof rawModel === "string" ? rawModel : (rawModel?.id ?? String(rawModel ?? ""));
  const rawSub = agent.subagentModel as string | { model?: string; id?: string } | null | undefined;
  const subagentModel = typeof rawSub === "string" ? rawSub : (rawSub?.model ?? rawSub?.id ?? undefined);
  const parentSessionId = typeof agent.parentSessionId === "string" ? agent.parentSessionId : undefined;
  const subagents = opts?.includeSubagents === false ? undefined : snapshotSubagents(agent.subagentTraces);
  const summary = readSessionSummary(agent.summary);
  return {
    model,
    ...(subagentModel ? { subagentModel: String(subagentModel) } : {}),
    ...(agent.thinkingConfig?.level ? { thinking: agent.thinkingConfig.level as string } : {}),
    ...(agent.cache ? { cache: agent.cache } : {}),
    ...(agent.context.systemPrompt ? { systemPrompt: agent.context.systemPrompt } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(subagents ? { subagents } : {}),
    ...(summary ? { summary } : {}),
  };
}

/** Builds a full serializable session snapshot from a live agent; in: `saveSessionDir` and `SessionJournal.snapshot`, out: `PersistedAgentSession`. */
export function buildSessionData(
  agent: SessionAgentLike,
  telemetry?: SessionTelemetry | SessionTotals | null,
  opts?: { includeSubagents?: boolean }
): PersistedAgentSession {
  const meta = buildSessionMeta(agent, opts);
  const totals = telemetry instanceof SessionTelemetry ? telemetry.toJSON() : (telemetry ?? undefined);
  const messages = inlineBinaryMedia(stripRedundantRawArguments(agent.context.messages));
  const fixedUsage = readFixedUsage(agent.fixedUsage?.() ?? []); // a validated deep copy: the live nodes keep changing
  // Field order is the on-disk layout contract: identity → config →
  // systemPrompt → totals → messages → lineage/traces. `instructions` is
  // intentionally never written: `systemPrompt` already embeds it (plus the
  // appended directives), so writing both duplicates the same data.
  return {
    version: 1,
    sessionId: agent.sessionId,
    model: meta["model"] as string,
    ...(meta["subagentModel"] ? { subagentModel: meta["subagentModel"] as string } : {}),
    ...(meta["thinking"] ? { thinking: meta["thinking"] as string } : {}),
    ...(meta["cache"] ? { cache: meta["cache"] as PersistedAgentSession["cache"] } : {}),
    ...(meta["systemPrompt"] ? { systemPrompt: meta["systemPrompt"] as string } : {}),
    ...(totals ? { totals } : {}),
    messages,
    ...(meta["parentSessionId"] ? { parentSessionId: meta["parentSessionId"] as string } : {}),
    ...(meta["subagents"] ? { subagents: meta["subagents"] as PersistedAgentSession["subagents"] } : {}),
    ...(agent.runMarks && agent.runMarks.length > 0
      ? { runs: agent.runMarks.map((r) => ({ ...r, ...(r.timing ? { timing: structuredClone(r.timing) } : {}) })) }
      : {}),
    ...(agent.usageTotals && agent.usageTotals.turns > 0
      ? { usage: JSON.parse(JSON.stringify(agent.usageTotals)) as UsageTotals }
      : {}),
    ...(fixedUsage.length > 0 ? { fixedUsage } : {}),
    ...(meta["summary"] ? { summary: meta["summary"] as SessionSummary } : {}),
  };
}

/**
 * Serializes a snapshot so every top-level field occupies exactly one line
 * (`  "key": <compact-json>`), except `messages`: the conversation array
 * expands with one line per turn (`    {…}`), so each turn stays readable
 * without exploding nested values vertically. The file stays valid JSON and
 * greppable. Field order follows `buildSessionData` (totals before messages).
 */
export function serializeSession(data: PersistedAgentSession): string {
  const full = { ...data, version: 1 } as Record<string, unknown>;
  const keys = Object.keys(full).filter((k) => full[k] !== undefined);
  const lines = ["{"];
  keys.forEach((k, i) => {
    const comma = i < keys.length - 1 ? "," : "";
    if (k === "messages" && Array.isArray(full[k])) {
      const turns = full[k] as unknown[];
      if (turns.length === 0) {
        lines.push(`  ${JSON.stringify(k)}: []${comma}`);
      } else {
        lines.push(`  ${JSON.stringify(k)}: [`);
        turns.forEach((t, j) => {
          lines.push(`    ${JSON.stringify(t)}${j < turns.length - 1 ? "," : ""}`);
        });
        lines.push(`  ]${comma}`);
      }
      return;
    }
    lines.push(`  ${JSON.stringify(k)}: ${JSON.stringify(full[k])}${comma}`);
  });
  lines.push("}");
  return lines.join("\n");
}

const MESSAGE_ROLES = new Set(["system", "user", "assistant", "tool"]);

/**
 * Index of the first structurally invalid message, or -1. A loaded snapshot
 * is untrusted input: provider history builders assume `role` + `content`
 * shapes, so a hand-edited or tampered file must fail at load, not as a
 * TypeError deep inside a request.
 */
export function findInvalidMessage(messages: unknown): number {
  if (!Array.isArray(messages)) return 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as { role?: unknown; content?: unknown } | null;
    if (!m || typeof m !== "object" || typeof m.role !== "string" || !MESSAGE_ROLES.has(m.role)) return i;
    if (typeof m.content === "string") continue;
    if (!Array.isArray(m.content)) return i;
    for (const part of m.content) {
      if (!part || typeof part !== "object" || typeof (part as { type?: unknown }).type !== "string") return i;
    }
  }
  return -1;
}

/** Load limits for session snapshots: a session over them throws `SessionLoadError` and is not touched. Unset = no limit (the default). */
export interface SessionLimits {
  /** Most messages a loaded session may have, the journal's included. */
  maxMessages?: number;
  /** Largest `session.json` (or single session file) to read, in characters of JSON; the journal is not counted. */
  maxBytes?: number;
}

/** Marker for a structurally valid payload that exceeds the configured limits. */
const OVER_LIMIT = Symbol("session-over-limit");

// Reads a stored `cache` field: one of the cache values, anything else is unset; in: a parsed session file, out: `PersistedAgentSession.cache`.
function toCacheOption(raw: unknown): CacheOption | undefined {
  return typeof raw === "string" && (CACHE_OPTIONS as readonly string[]).includes(raw)
    ? (raw as CacheOption)
    : undefined;
}

// Parses a `version: 1` snapshot (the one format the SDK writes) or flags it over-limit; anything else is null; in: raw file text, out: a session, null or OVER_LIMIT.
function parseSession(raw: string, limits?: SessionLimits): PersistedAgentSession | null | typeof OVER_LIMIT {
  const maxMessages = limits?.maxMessages ?? Number.POSITIVE_INFINITY;
  const maxBytes = limits?.maxBytes ?? Number.POSITIVE_INFINITY;
  const text = (raw ?? "").trim();
  if (!text) return null;
  // Oversized payloads are rejected, but flagged as over-limit (NOT corrupt).
  if (text.length > maxBytes) return OVER_LIMIT;
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    return null; // why: text that is not JSON is a corrupt file, not an error of the caller
  }
  if (!isRecord(obj) || obj.version !== 1) return null;
  if (!obj.sessionId && !Array.isArray(obj.messages)) return null;
  if (obj.sessionId !== undefined && typeof obj.sessionId !== "string") return null;
  if (obj.messages !== undefined && !Array.isArray(obj.messages)) return null;
  const messages = Array.isArray(obj.messages) ? (obj.messages as Message[]) : [];
  if (messages.length > maxMessages) return OVER_LIMIT;
  return {
    version: 1,
    sessionId: (obj.sessionId as string | undefined) ?? createSessionId(),
    model: typeof obj.model === "string" ? obj.model : "",
    subagentModel: obj.subagentModel as string | undefined,
    thinking: obj.thinking as string | undefined,
    cache: toCacheOption(obj.cache),
    systemPrompt: obj.systemPrompt as string | undefined,
    messages,
    totals: obj.totals as SessionTotals | undefined,
    parentSessionId: obj.parentSessionId as string | undefined,
    subagents: obj.subagents as Record<string, PersistedSubAgentTrace> | undefined,
    ...(typeof obj.epoch === "string" ? { epoch: obj.epoch } : {}),
    ...(Array.isArray(obj.runs)
      ? {
          runs: obj.runs
            .filter(
              (r): r is SessionRunMark =>
                isRecord(r) && typeof r.id === "string" && typeof r.i === "number" && typeof r.at === "number"
            )
            .map((r) => {
              const timing = r.timing !== undefined ? readRunTiming(r.timing) : undefined;
              return timing ? { ...r, timing } : { id: r.id, i: r.i, at: r.at, ...(r.end ? { end: r.end } : {}) };
            }),
        }
      : {}),
    ...(isRecord(obj.usage) ? { usage: obj.usage as unknown as UsageTotals } : {}),
    ...(Array.isArray(obj.fixedUsage) ? { fixedUsage: readFixedUsage(obj.fixedUsage) } : {}),
    ...(isRecord(obj.pending) &&
    Array.isArray(obj.pending.steer) &&
    Array.isArray(obj.pending.queue) &&
    obj.pending.steer.length + obj.pending.queue.length > 0
      ? { pending: obj.pending as unknown as SessionPending }
      : {}),
    ...(Array.isArray(obj.tools)
      ? {
          tools: obj.tools.filter(
            (t): t is SessionToolRecord => isRecord(t) && typeof t.id === "string" && typeof t.name === "string"
          ),
        }
      : {}),
    ...(readSessionSummary(obj.summary) ? { summary: readSessionSummary(obj.summary) } : {}),
  };
}

/** Parses a session snapshot (`version: 1`). Returns null for empty, corrupt, unknown or over-limit input. */
export function deserializeSession(raw: string, limits?: SessionLimits): PersistedAgentSession | null {
  const parsed = parseSession(raw, limits);
  if (parsed === OVER_LIMIT || parsed === null) return null;
  return findInvalidMessage(parsed.messages) === -1 ? parsed : null;
}

/** Outcome of {@link inspectSessionPayload}. */
export type SessionPayloadStatus = "ok" | "empty" | "corrupt" | "over_limit";

/**
 * Like {@link deserializeSession} but says WHY a payload did not load. A
 * valid snapshot that merely exceeds the load limits is `over_limit`, never
 * `corrupt`, so persistence never quarantines (or loops on) healthy data.
 */
export function inspectSessionPayload(
  raw: string,
  limits?: SessionLimits
): { status: SessionPayloadStatus; session?: PersistedAgentSession } {
  if (!(raw ?? "").trim()) return { status: "empty" };
  const parsed = parseSession(raw, limits);
  if (parsed === OVER_LIMIT) return { status: "over_limit" };
  if (parsed === null || findInvalidMessage(parsed.messages) !== -1) return { status: "corrupt" };
  return { status: "ok", session: parsed };
}

/** Loads a session file. Returns null when missing or corrupt. */
export function loadSessionFile(filePath: string, limits?: SessionLimits): PersistedAgentSession | null {
  const resolved = path.resolve(filePath);
  const read = readWithBackup(resolved, isLoadableSession);
  return read ? sessionFromPayload(read.text, resolved, limits) : null;
}

// True when a stored payload is a usable snapshot (a valid one over the load limits counts); in: raw file text, out: readWithBackup's fallback decision.
function isLoadableSession(raw: string): boolean {
  const status = inspectSessionPayload(raw).status;
  return status === "ok" || status === "over_limit";
}

/**
 * Shared load tail: corrupt/empty -> null (callers start fresh), but a valid
 * over-limit snapshot throws so the app cannot silently start blank and then
 * overwrite a healthy long-running session.
 */
function sessionFromPayload(raw: string, file: string, limits?: SessionLimits): PersistedAgentSession | null {
  const res = inspectSessionPayload(raw, limits);
  if (res.status === "over_limit") throw overLimitError(file, limits);
  return res.session ?? null;
}

// The SessionLoadError of a session over its load limits (the files are never modified); in: sessionFromPayload and loadSessionDir after the journal, out: the error to throw.
function overLimitError(file: string, limits: SessionLimits | undefined): SessionLoadError {
  return new SessionLoadError(
    `[Agent Accelerator] Session "${file}" exceeds the load limits (maxMessages ${limits?.maxMessages ?? "none"}, maxBytes ${limits?.maxBytes ?? "none"}). Raise them (\`persist.loadLimits\`, or the limits argument) or archive the file; it was NOT modified.`,
    { file }
  );
}

/** Public name of the durable writer (temp file, fsync, `.bak`, atomic rename): a crash or power cut never leaves half-written JSON. */
export const writeFileAtomic: typeof writeFileDurable = writeFileDurable;

/** Session id grammar: no traversal, no slashes, no hidden files. */
function assertValidSessionId(sessionId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(sessionId)) {
    throw new ValidationError(
      `[Agent Accelerator] Invalid sessionId "${sessionId}": must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`
    );
  }
}

/** Renames a genuinely corrupt snapshot to `*.corrupt-<ts>` before it is overwritten (a healthy one over the load limits is our own prior save and is just rewritten). */
export function quarantineIfCorrupt(file: string): void {
  try {
    if (inspectSessionPayload(fs.readFileSync(file, "utf8")).status === "corrupt")
      fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
  } catch {
    // why: no file yet, or it cannot be read: nothing to quarantine.
  }
}

/** Renames a journal whose non-final lines contain invalid JSON or non-object records to `*.corrupt-<ts>` before a snapshot overwrites it. */
export function quarantineJournalIfCorrupt(file: string): void {
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    for (let k = 0; k < lines.length; k++) {
      const line = lines[k]?.trim() ?? "";
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (lines.slice(k + 1).some((l) => l.trim())) fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
        return;
      }
      if (!isRecord(parsed)) {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
        return;
      }
    }
  } catch {
    // why: no journal yet or already unreadable.
  }
}

/** Saves an agent + telemetry snapshot as a pretty-printed `.json` document (2-space indent). Throws when the file cannot be written; the agent's own persistence catches that and calls `persist.onPersistError`. */
export function saveSessionFile(
  filePath: string,
  agent: SessionAgentLike,
  telemetry?: SessionTelemetry | SessionTotals | null
): void {
  const resolved = path.resolve(filePath);
  quarantineIfCorrupt(resolved);
  const data = buildSessionData(agent, telemetry);
  writeFileAtomic(resolved, serializeSession(data) + "\n");
}

// ---------------------------------------------------------------------------
// Session directories: sessions/<sessionId>/{session.json, media/*}
// ---------------------------------------------------------------------------

// True for an http(s) link, which stays a reference instead of being saved as media; in: embeddedMedia, out: a boolean.
function isHttpRef(value: string): boolean {
  return value.startsWith("http://") || value.startsWith("https://");
}

// Splits a `data:<mime>;base64,<payload>` string; in: embeddedMedia, out: its mime type and payload or undefined.
function parseDataUrl(value: string): { mimeType: string; base64: string } | undefined {
  const m = value.match(/^data:([^;,]+)?(?:;[^,]*)?;base64,(.+)$/s);
  if (m && m[2]) return { mimeType: m[1] || "application/octet-stream", base64: m[2] };
  return undefined;
}

// File extension for saved media from its mime type, else its filename, else `bin`; in: embeddedMedia, out: the extension.
function extForMedia(mimeType?: string, filename?: string): string {
  const mime = beforeFirst((mimeType || "").toLowerCase(), ";").trim();
  const known: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/ogg": "ogg",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
    "application/pdf": "pdf",
    "text/csv": "csv",
    "text/plain": "txt",
  };
  if (mime && known[mime]) return known[mime]!;
  if (filename) {
    const ext = beforeFirst(filename, "?").split(".").pop()?.toLowerCase() ?? "";
    if (/^[a-z0-9]{1,5}$/.test(ext)) return ext;
  }
  if (mime) {
    const sub = mime.split("/").pop()?.toLowerCase() ?? "";
    if (/^[a-z0-9]{1,5}$/.test(sub)) return sub;
  }
  return "bin";
}

// Finds embedded media bytes in a part (binary, `data:` URL or raw base64); remote URLs and local paths are references and give undefined; in: any content part, out: extractMediaToDir and the session journal.
export function embeddedMedia(
  part: ContentPart
): { key: MediaKey; bytes: Uint8Array; mimeType?: string; ext: string } | undefined {
  const key = mediaKeyOf(part);
  if (!key) return undefined;
  const raw: unknown = Reflect.get(part, key);
  const givenMime: unknown = Reflect.get(part, "mimeType");
  const filename: unknown = Reflect.get(part, "filename");
  let bytes: Uint8Array;
  let mimeType = typeof givenMime === "string" ? givenMime : undefined;
  if (raw instanceof Uint8Array) bytes = raw;
  else if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);
  else if (typeof raw === "string") {
    if (isHttpRef(raw)) return undefined; // remote reference: the provider fetches it per turn
    const dataUrl = raw.startsWith("data:") ? parseDataUrl(raw) : undefined;
    if (dataUrl) {
      bytes = base64ToBytes(dataUrl.base64);
      mimeType = mimeType ?? dataUrl.mimeType;
    } else if (looksLikeBase64(raw)) bytes = base64ToBytes(raw.replace(/\s/g, ""));
    else return undefined; // local path or short label: keep as reference
  } else return undefined;
  return {
    key,
    bytes,
    ...(mimeType ? { mimeType } : {}),
    ext: extForMedia(mimeType, typeof filename === "string" ? filename : undefined),
  };
}

/** The file name of one saved media item under `media/`: its kind and a hash of its bytes, so a name never stands for other bytes. Used by `saveSessionDir` and the session journal. */
export function mediaFileName(found: { key: MediaKey; bytes: Uint8Array; ext: string }): string {
  return `${found.key}-h${createHash("sha256").update(found.bytes).digest("hex").slice(0, 16)}.${found.ext}`;
}

/** The `media/…` reference of a part that points at a file in the session folder's own `media/`, as loading left it, so a saved session keeps working when its folder moves. Used by `saveSessionDir` and the session journal. */
export function ownMediaRef(part: ContentPart, sessionDir: string): { key: MediaKey; ref: string } | undefined {
  const key = mediaKeyOf(part);
  if (!key) return undefined;
  const value: unknown = Reflect.get(part, key);
  if (typeof value !== "string" || !path.isAbsolute(value)) return undefined;
  const rel = path.relative(path.resolve(sessionDir, "media"), value);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
  return { key, ref: `media/${rel.split(path.sep).join("/")}` };
}

// Copy of the messages that keeps media bytes (structuredClone, else JSON); in: extractMediaToDir/resolveMediaPaths, out: a new array.
function cloneMessages(messages: Message[]): Message[] {
  try {
    return structuredClone(messages);
  } catch {
    // why: `structuredClone` cannot copy some values, so the JSON copy below is used.
  }
  try {
    return JSON.parse(JSON.stringify(messages));
  } catch {
    return [...messages];
  }
}

// Writes one media file only when its bytes differ from what is on disk, durably and without a `.bak`; in: extractMediaToDir, out: nothing (throws when the write fails).
function writeMediaFile(dest: string, bytes: Uint8Array): void {
  try {
    const current = fs.readFileSync(dest);
    if (current.length === bytes.length && Buffer.compare(current, bytes) === 0) return;
  } catch {
    // why: no file yet (or it cannot be read): it is written below.
  }
  writeFileDurable(dest, bytes, { backup: false });
}

/**
 * Embedded binary media (bytes, data URLs, base64) of `messages` is written to `<sessionDir>/media/` and those parts, and paths
 * into that folder, are rewritten to relative `media/…` paths. Remote URLs and other filesystem paths stay references. Nothing is deleted here and a file whose bytes are
 * unchanged is not rewritten, so the previous `session.json` keeps working until the new one is in place; call `removeOrphanMedia`
 * after it. A file that cannot be written keeps its media inline in the session (nothing is lost) and sends a
 * `session.media_write_failed` warning.
 */
export function extractMediaToDir(messages: Message[], sessionDir: string): Message[] {
  const cloned = cloneMessages(messages);
  const root = path.resolve(sessionDir);
  const mediaDir = path.resolve(root, "media");
  if (!mediaDir.startsWith(root + path.sep) && mediaDir !== root) {
    throw new SecurityPolicyError("[Agent Accelerator] Media dir escapes session dir");
  }
  for (const msg of cloned) {
    if (!Array.isArray((msg as Message).content)) continue;
    for (const part of (msg as Message).content as ContentPart[]) {
      const found = embeddedMedia(part);
      if (!found) {
        const own = ownMediaRef(part, root);
        if (own) Reflect.set(part, own.key, own.ref);
        continue;
      }
      const { key, bytes, mimeType } = found;
      const file = mediaFileName(found);
      const dest = path.resolve(mediaDir, file);
      if (!dest.startsWith(mediaDir + path.sep)) continue;
      try {
        writeMediaFile(dest, bytes);
      } catch (err) {
        telemetryBus.emitWarning(
          "session.media_write_failed",
          `[Agent Accelerator] Could not write ${dest}; the media stays inside the session file: ${err instanceof Error ? err.message : String(err)}`,
          { file: dest }
        );
        continue;
      }
      Reflect.set(part, key, `media/${file}`);
      if (mimeType) Reflect.set(part, "mimeType", mimeType);
    }
  }

  return cloned;
}

// The names the SDK gives saved media, and the numbered ones of saves before 1.7.5; in: removeOrphanMedia, out: matches.
const SAVED_MEDIA = /(?:image|audio|video|file)-(?:\d+|h[0-9a-f]{16})\.[a-z0-9]{1,5}/g;

/** Removes the saved media files that neither the new `session.json` nor the journal beside it names, whatever the path form. Call it only after `session.json` was replaced. Never removes anything else. */
function removeOrphanMedia(sessionDir: string, snapshot: string): void {
  const mediaDir = path.resolve(sessionDir, "media");
  let journal = "";
  try {
    journal = fs.readFileSync(path.join(sessionDir, JOURNAL_FILE), "utf8");
  } catch {
    // why: no journal: the snapshot is the whole session.
  }
  const named = new Set(`${snapshot}\n${journal}`.match(SAVED_MEDIA) ?? []);
  let names: string[];
  try {
    names = fs.readdirSync(mediaDir);
  } catch {
    return; // why: no media folder, so there is nothing to remove.
  }
  for (const f of names) {
    if (f.match(SAVED_MEDIA)?.[0] !== f || named.has(f)) continue;
    try {
      fs.unlinkSync(path.join(mediaDir, f));
    } catch {
      // why: an orphan that cannot be removed is only wasted space; the next save tries again.
    }
  }
}

/**
 * Resolves `media/…` relative refs to absolute paths anchored at the session
 * folder, so a resumed session runs from any cwd. Absolute paths, URLs, and
 * non-media strings pass through untouched. Rejects traversal outside dir.
 */
export function resolveMediaPaths(messages: Message[], sessionDir: string): Message[] {
  const cloned = cloneMessages(messages);
  const root = path.resolve(sessionDir);
  for (const msg of cloned) {
    if (!Array.isArray((msg as Message).content)) continue;
    for (const part of (msg as Message).content as ContentPart[]) {
      const key = mediaKeyOf(part);
      if (!key) continue;
      const v: unknown = Reflect.get(part, key);
      if (typeof v === "string" && (v === "media" || v.startsWith("media/"))) {
        if (v.includes("..") || path.isAbsolute(v)) continue;
        const resolved = path.resolve(root, v);
        if (!resolved.startsWith(root + path.sep) && resolved !== root) continue;
        Reflect.set(part, key, resolved);
      }
    }
  }
  return cloned;
}

// Resolves the `media/…` references of waiting prompts the way `resolveMediaPaths` does for messages (the journal saves their media as files too); in: loadSessionDir, out: the same prompts with absolute paths inside the folder.
function resolvePendingMedia(pending: SessionPending, sessionDir: string): SessionPending {
  const one = (w: SessionPendingPrompt): SessionPendingPrompt => {
    if (typeof w.prompt === "string") return w;
    const [msg] = resolveMediaPaths([{ role: "user", content: w.prompt }], sessionDir);
    return msg ? { ...w, prompt: msg.content as ContentPart[] } : w;
  };
  return { steer: pending.steer.map(one), queue: pending.queue.map(one) };
}

/** `<rootDir>/<sessionId>` — one folder per session. Validates traversal. */
export function sessionDirFor(rootDir: string, sessionId: string): string {
  assertValidSessionId(sessionId);
  const root = path.resolve(rootDir);
  const dir = path.resolve(root, sessionId);
  const rel = path.relative(root, dir);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new SecurityPolicyError(`[Agent Accelerator] Session dir escapes root: ${sessionId}`);
  }
  return dir;
}

/** `<rootDir>/<sessionId>/background` — durable background task folder for one session. */
export function backgroundDirFor(rootDir: string, sessionId: string): string {
  return path.join(sessionDirFor(rootDir, sessionId), "background");
}

/**
 * Saves a session as a folder: `session.json` plus `media/*` for embedded bytes. Returns the session folder. Re-saving the same
 * session id rewrites it without leaving orphans. The order is crash-safe: media files first (unchanged ones are not rewritten),
 * then the atomic `session.json` swap, then the removal of media the new snapshot no longer uses. Throws when the folder or the file
 * cannot be written; the agent's own persistence catches that and calls `persist.onPersistError`.
 */
export function saveSessionDir(
  rootDir: string,
  agent: SessionAgentLike,
  telemetry?: SessionTelemetry | SessionTotals | null
): string {
  // sessionDirFor already enforces assertValidSessionId.
  const sessionDir = sessionDirFor(rootDir, agent.sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const messages = extractMediaToDir(agent.context.messages, sessionDir);
  saveSubAgentTracesToDir(sessionDir, agent.subagentTraces);
  const data = buildSessionData({ ...agent, context: { ...agent.context, messages } }, telemetry, {
    includeSubagents: false,
  });
  const target = path.join(sessionDir, "session.json");
  quarantineIfCorrupt(target);
  const snapshot = serializeSession(data) + "\n";
  writeFileAtomic(target, snapshot);
  removeOrphanMedia(sessionDir, snapshot);
  return sessionDir;
}

/** Name of the append-only step log next to `session.json` (see `session/journal.ts`). */
export const JOURNAL_FILE = "journal.ndjson";

// Snapshot fields a `meta` journal record replaces (everything except messages, identity and totals).
const JOURNAL_META_KEYS = [
  "model",
  "subagentModel",
  "thinking",
  "cache",
  "systemPrompt",
  "parentSessionId",
  "subagents",
  "summary",
] as const;

// Validates a compaction breakpoint read from disk or journal; in: parseSession/buildSessionMeta/replayJournal, out: SessionSummary or undefined.
function readSessionSummary(value: unknown): SessionSummary | undefined {
  if (!isRecord(value)) return undefined;
  const upTo = value.upTo;
  const text = value.text;
  const at = value.at;
  if (typeof upTo !== "number" || !Number.isInteger(upTo) || upTo < 0) return undefined;
  if (typeof text !== "string" || !text.trim()) return undefined;
  if (typeof at !== "number" || !Number.isFinite(at) || at < 0) return undefined;
  return { upTo, text, at };
}

// Applies a journal to its snapshot: records of the snapshot's own epoch only, `msg` by index (already-present ones skipped), `run` adds a run boundary and starts the tool results over (as the live run start does), `end` closes one, `usage` replaces the agent's spending totals, `tool` keeps a finished tool result, `pending` replaces the waiting prompts, `meta` replaces config fields, unknown record types ignored; a torn last line is dropped, damage earlier stops the replay with a bus warning; in: the parsed snapshot + journal text, out: loadSessionDir.
function replayJournal(snapshot: PersistedAgentSession, text: string, file: string): PersistedAgentSession {
  if (!snapshot.epoch) return snapshot;
  const lines = text.split("\n");
  const session: PersistedAgentSession = { ...snapshot, messages: [...snapshot.messages] };
  let sawHeader = false;
  const stop = (reason: string, line: number): void => {
    telemetryBus.emitWarning(
      "session.journal_corrupt",
      `[Agent Accelerator] ${path.basename(file)} line ${line + 1}: ${reason}; the rest of the journal is ignored.`,
      { file, line: line + 1 }
    );
  };
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k]!.trim();
    if (!line) continue;
    let rec: {
      t?: unknown;
      e?: unknown;
      i?: unknown;
      m?: unknown;
      p?: unknown;
      id?: unknown;
      at?: unknown;
      u?: unknown;
      status?: unknown;
      turn?: unknown;
      timing?: unknown;
      w?: unknown;
      call?: unknown;
      name?: unknown;
      result?: unknown;
      isError?: unknown;
      stopped?: unknown;
      parts?: unknown;
    };
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) {
        stop("not a JSON object", k);
        break;
      }
      rec = parsed;
    } catch {
      if (lines.slice(k + 1).some((l) => l.trim())) stop("not valid JSON", k); // a torn LAST line is just a cut-off write
      break;
    }
    if (!sawHeader) {
      sawHeader = true;
      if (rec.t !== "base" || rec.e !== snapshot.epoch) return snapshot; // a journal from before this snapshot
      continue;
    }
    if (rec.t === "msg" && typeof rec.i === "number") {
      if (rec.i < session.messages.length) continue; // already in the snapshot
      if (rec.i > session.messages.length || findInvalidMessage([rec.m]) !== -1) {
        stop(rec.i > session.messages.length ? "a message is missing before this one" : "invalid message", k);
        break;
      }
      session.messages.push(rec.m as Message);
      // A turn that asks for tools makes the results kept so far history: with an id like `call_0` used again, one of
      // them would answer a call of this turn that a crash left open.
      const m = rec.m as Message;
      if (m.role === "assistant" && Array.isArray(m.content) && m.content.some((c) => c.type === "tool_call"))
        delete session.tools;
    } else if (
      rec.t === "run" &&
      typeof rec.id === "string" &&
      typeof rec.i === "number" &&
      typeof rec.at === "number"
    ) {
      if (!session.runs?.some((r) => r.id === rec.id)) {
        session.runs = [...(session.runs ?? []), { id: rec.id, i: rec.i, at: rec.at }];
        // The results kept so far belong to earlier runs: with short ids (`call_0`) reused by every run, one of them
        // would otherwise "finish" a call this run left open after a crash.
        delete session.tools;
      }
    } else if (rec.t === "timing" && typeof rec.id === "string") {
      const turn = readTurnTiming(rec.turn);
      const marks = session.runs;
      const mark = marks?.find((r) => r.id === rec.id);
      if (marks && mark && turn) {
        const existing = mark.timing?.turns ?? [];
        const turns = existing.some((t) => t.turn === turn.turn)
          ? existing.map((t) => (t.turn === turn.turn ? turn : t))
          : [...existing, turn];
        const nextTiming = summarizeRunTiming(turns, {
          runId: mark.id,
          sessionId: session.sessionId,
          startedAt: mark.timing?.startedAt ?? mark.at,
          endedAt: Math.max(mark.timing?.endedAt ?? mark.at, turn.endedAt),
          durationMs: Math.max(mark.timing?.durationMs ?? 0, turn.endedAt - (mark.timing?.startedAt ?? mark.at)),
          ...(mark.timing?.setupMs !== undefined ? { setupMs: mark.timing.setupMs } : {}),
          ...(mark.timing?.work ? { work: mark.timing.work } : {}),
        });
        session.runs = marks.map((r) => (r === mark ? { ...r, timing: nextTiming } : r));
      }
    } else if (rec.t === "work" && typeof rec.id === "string") {
      const work = readWorkTiming(rec.w);
      const marks = session.runs;
      const mark = marks?.find((r) => r.id === rec.id);
      if (marks && mark?.timing && work) {
        session.runs = marks.map((r) => (r === mark && r.timing ? { ...r, timing: { ...r.timing, work } } : r));
      }
    } else if (rec.t === "end" && typeof rec.id === "string" && typeof rec.status === "string") {
      const marks = session.runs;
      const mark = marks?.find((r) => r.id === rec.id);
      if (marks && mark) {
        const parsedTiming = rec.timing !== undefined ? readRunTiming(rec.timing) : undefined;
        session.runs = marks.map((r) =>
          r === mark ? { ...r, end: rec.status as SessionRunEnd, ...(parsedTiming ? { timing: parsedTiming } : {}) } : r
        );
      }
    } else if (rec.t === "tool" && typeof rec.call === "string" && typeof rec.name === "string") {
      session.tools = [
        ...(session.tools ?? []).filter((x) => x.id !== rec.call),
        {
          id: rec.call,
          name: rec.name,
          result: rec.result,
          ...(rec.isError ? { isError: true } : {}),
          ...(rec.stopped ? { stopped: true } : {}),
          ...(Array.isArray(rec.parts) ? { parts: rec.parts as ContentPart[] } : {}),
        },
      ];
    } else if (rec.t === "usage" && rec.u && typeof rec.u === "object") {
      session.usage = rec.u as UsageTotals; // latest record wins
    } else if (rec.t === "fixed" && "u" in rec) {
      const nodes = readFixedUsage(rec.u); // latest record wins; `null` (or nothing usable) clears it
      if (nodes.length > 0) session.fixedUsage = nodes;
      else delete session.fixedUsage;
    } else if (rec.t === "pending" && rec.p && typeof rec.p === "object") {
      const p = rec.p as SessionPending; // latest record wins
      if (Array.isArray(p.steer) && Array.isArray(p.queue)) {
        if (p.steer.length + p.queue.length > 0) session.pending = p;
        else delete session.pending;
      }
    } else if (rec.t === "meta" && rec.m && typeof rec.m === "object") {
      const meta = rec.m as Record<string, unknown>;
      for (const key of JOURNAL_META_KEYS) {
        if (key === "summary") {
          const parsedSummary = readSessionSummary(meta[key]);
          if (parsedSummary) session.summary = parsedSummary;
          else delete session.summary;
        } else if (key in meta) Reflect.set(session, key, meta[key]);
        else delete session[key];
      }
    }
  }
  return session;
}

/** A loaded session folder: snapshot (media paths resolved) + folder location. */
export interface LoadedSessionDir {
  session: PersistedAgentSession;
  dir: string;
}

/**
 * Loads a session folder (`<dir>/` or `<dir>/session.json`), or a single session file (`persist.file`). Relative `media/…` refs resolve against the folder (in messages, and in waiting prompts from the journal).
 * Returns null when nothing loadable exists.
 */
export function loadSessionDir(sessionPath: string, limits?: SessionLimits): LoadedSessionDir | null {
  try {
    const resolved = path.resolve(sessionPath);
    let dir = resolved;
    try {
      const st = fs.statSync(resolved);
      if (st.isFile()) {
        const single = loadSessionFile(resolved, limits);
        if (!single) return null;
        dir = path.dirname(resolved);
        if (single.messages) {
          single.messages = resolveMediaPaths(single.messages, dir);
        }
        return { session: single, dir };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      // path does not exist yet — fall through to session.json lookup
    }
    const file = path.join(dir, "session.json");
    const read = readWithBackup(file, isLoadableSession, { throwOnReadError: true });
    if (!read) return null;
    const snapshot = sessionFromPayload(read.text, file, limits);
    if (!snapshot) return null;
    let journal: string | undefined;
    try {
      journal = fs.readFileSync(path.join(dir, JOURNAL_FILE), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      journal = undefined; // no journal: the snapshot is the whole session
    }
    const data = journal ? replayJournal(snapshot, journal, path.join(dir, JOURNAL_FILE)) : snapshot;
    if (data.messages.length > (limits?.maxMessages ?? Number.POSITIVE_INFINITY)) throw overLimitError(file, limits); // the journal's messages count too
    const fileTraces = loadSubAgentTraces(dir);
    if (Object.keys(fileTraces).length > 0) {
      data.subagents = { ...(data.subagents ?? {}), ...fileTraces };
    }
    data.messages = resolveMediaPaths(data.messages, dir);
    if (data.pending) data.pending = resolvePendingMedia(data.pending, dir);
    return { session: data, dir };
  } catch (err) {
    if (err instanceof SessionLoadError) throw err;
    throw new SessionLoadError(
      `[Agent Accelerator] Could not read session "${sessionPath}": ${err instanceof Error ? err.message : String(err)}`,
      { file: sessionPath }
    );
  }
}

/** Most-recently-modified `sessions/<id>` folder, for resume-latest CLIs. */
export function findLatestSessionDir(rootDir: string): string | null {
  try {
    const root = path.resolve(rootDir);
    if (!fs.existsSync(root)) return null;
    let best: { dir: string; mtime: number } | null = null;
    for (const entry of fs.readdirSync(root)) {
      const file = path.join(root, entry, "session.json");
      try {
        const st = fs.statSync(file);
        if (!st.isFile()) continue;
        let mtime = st.mtimeMs;
        try {
          mtime = Math.max(mtime, fs.statSync(path.join(root, entry, JOURNAL_FILE)).mtimeMs); // steps land in the journal
        } catch {
          // why: no journal yet.
        }
        if (!best || mtime > best.mtime) best = { dir: path.join(root, entry), mtime };
      } catch {
        continue;
      }
    }
    return best?.dir ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Session validation (append-only; deserializeSession above only gained
// size/version guards, no behavior change otherwise).
// ---------------------------------------------------------------------------

// A SessionLoadError with the SDK prefix; in: validateSessionData, out: the error.
function sessionLoadError(message: string): SessionLoadError {
  return new SessionLoadError(`[Agent Accelerator] Invalid session: ${message}`);
}

/**
 * Manual Zod-like validation for session snapshots (no new deps).
 * Checks `version===1`, string `sessionId`, array `messages`, that it serializes to JSON, and the optional `limits`
 * (none by default). Throws a `SessionLoadError`-named Error on failure; returns the typed session on success.
 */
export function validateSessionData(data: unknown, limits?: SessionLimits): PersistedAgentSession {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw sessionLoadError("expected an object");
  }
  const obj = data as Record<string, unknown>;
  if (obj.version !== 1) {
    throw sessionLoadError(`unsupported version ${String((obj as { version?: unknown }).version)} (expected 1)`);
  }
  if (typeof obj.sessionId !== "string" || obj.sessionId.length === 0) {
    throw sessionLoadError("sessionId must be a non-empty string");
  }
  if (!Array.isArray(obj.messages)) {
    throw sessionLoadError("messages must be an array");
  }
  const maxMessages = limits?.maxMessages ?? Number.POSITIVE_INFINITY;
  if ((obj.messages as unknown[]).length > maxMessages) {
    throw sessionLoadError(`too many messages (${(obj.messages as unknown[]).length} > ${maxMessages})`);
  }
  let approxBytes = 0;
  try {
    approxBytes = JSON.stringify(data)?.length ?? 0;
  } catch {
    throw sessionLoadError("session is not JSON-serializable");
  }
  const maxBytes = limits?.maxBytes ?? Number.POSITIVE_INFINITY;
  if (approxBytes > maxBytes) {
    throw sessionLoadError(`session JSON too large (${approxBytes} > ${maxBytes} bytes)`);
  }
  return data as PersistedAgentSession;
}

/** Reports a usage or cost anomaly on the telemetry bus. The bus never throws and never logs. */
export function reportUsageAnomaly(detail: { type: string; [k: string]: unknown }): void {
  telemetryBus.emitWarning(detail.type, `usage anomaly: ${detail.type}`, detail);
}

// ---------------------------------------------------------------------------
// Canonical usage invariants.
// ---------------------------------------------------------------------------
/**
 * Canonical usage invariants (provider-agnostic):
 * - all token counts are finite integers >= 0;
 * - `cachedTokens` / `cacheReadTokens` are a SUBSET of `inputTokens`
 *   (cache hits cannot exceed input; aggregates clamp — see `accumulateUsage`
 *   in `agent/loop.ts`), so hit rates never exceed 100%;
 * - `thinkingTokens` is a SUBSET of `outputTokens` when both are reported
 *   (reasoning is generated output); providers that omit one side are
 *   accepted, only impossible `thinking > output` with both present fails.
 *
 * Test helper: throws a ValidationError describing the first violation, returns void
 * when invariants hold. Not called in hot paths (validation only).
 */
export function assertUsageInvariants(usage: TokenUsage): void {
  const fail = (msg: string): never => {
    throw new ValidationError(`[Agent Accelerator] Invalid usage: ${msg}`);
  };
  const ints: Array<[string, unknown]> = [
    ["inputTokens", usage.inputTokens],
    ["outputTokens", usage.outputTokens],
    ["totalTokens", usage.totalTokens],
  ];
  for (const [k, v] of ints) {
    if (typeof v !== "number" || !Number.isFinite(v as number) || (v as number) < 0) {
      fail(`${k} must be a finite number >= 0 (got ${String(v)})`);
    }
  }
  const optional: Array<[string, unknown]> = [
    ["cachedTokens", usage.cachedTokens],
    ["cacheReadTokens", usage.cacheReadTokens],
    ["cacheWriteTokens", usage.cacheWriteTokens],
    ["thinkingTokens", usage.thinkingTokens],
  ];
  for (const [k, v] of optional) {
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v as number) || (v as number) < 0) {
      fail(`${k} must be a finite number >= 0 when present (got ${String(v)})`);
    }
  }
  const input = usage.inputTokens ?? 0;
  for (const k of ["cachedTokens", "cacheReadTokens"] as const) {
    const v = usage[k] ?? 0;
    if (v > input) fail(`${k} (${v}) exceeds inputTokens (${input})`);
  }
  if (usage.thinkingTokens !== undefined && usage.outputTokens !== undefined) {
    if (usage.thinkingTokens > usage.outputTokens) {
      fail(`thinkingTokens (${usage.thinkingTokens}) exceeds outputTokens (${usage.outputTokens})`);
    }
  }
}

// ---------------------------------------------------------------------------
// One cost model — integer micro-USD accumulation.
// ---------------------------------------------------------------------------

/** Where a priced cost came from. Unknown stays unknown, never 0. */
export type CostSource = "provider" | "catalog" | "unknown";

/** Integer micro-USD breakdown behind a priced cost. */
interface CostBreakdown {
  inputMicroUSD: number;
  outputMicroUSD: number;
  cacheReadMicroUSD: number;
  cacheWriteMicroUSD: number;
  audioMicroUSD: number;
  totalMicroUSD: number;
  /** Which price tier applied (`base` or e.g. `context_over_200k` / `tiers:<size>`). */
  tier: string;
  /** Multiplier applied for the service tier (estimate — see below). */
  serviceTierMultiplier: number;
  serviceTier?: string;
}

/** Cost result of `priceUsage`: the `TokenUsage.cost` fields + source + breakdown. */
export type PricedCost = NonNullable<TokenUsage["cost"]> & {
  source: CostSource;
  breakdown: CostBreakdown;
};

/**
 * Service-tier price multipliers. Aligned with pi
 * (`api/openai-responses.ts:387`): `flex` trades latency for ~0.5x price,
 * `priority`/`fast` reserve capacity at ~2x (`2.5x` for `gpt-5.5`).
 * Standard/default is 1.0. Estimates because vendors do not publish exact
 * tier multipliers in the catalog.
 */
const SERVICE_TIER_MULTIPLIERS: Record<string, number> = {
  flex: 0.5,
  priority: 2,
  fast: 2,
};

// Price multiplier for a service tier (flex 0.5, priority 2, 2.5 for gpt-5.5; estimates); in: priceUsage, out: the multiplier and tier name.
function serviceTierMultiplier(serviceTier?: string, modelId?: string): { multiplier: number; tier?: string } {
  if (!serviceTier) return { multiplier: 1 };
  const lower = serviceTier.toLowerCase();
  if (lower === "priority" || lower === "fast") {
    if (typeof modelId === "string" && modelId.includes("gpt-5.5")) {
      return { multiplier: 2.5, tier: serviceTier };
    }
    return { multiplier: 2, tier: serviceTier };
  }
  const m = SERVICE_TIER_MULTIPLIERS[lower];
  return m !== undefined ? { multiplier: m, tier: serviceTier } : { multiplier: 1, tier: serviceTier };
}

// Integer micro-USD to dollars; in: priceUsage, out: a number.
function toDollars(microUSD: number): number {
  return microUSD / 1_000_000;
}

// One long-context price of a catalog model (`cost.tiers[]`, or `cost.context_over_200k`): it holds for a request whose input is above the tier's size.
type PriceTier = {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  tier?: { type?: string; size?: number };
};

// The token count a tier starts above; in: longContextPrice, out: the size, or Infinity for an entry that states none.
function tierSize(tier: PriceTier): number {
  return typeof tier?.tier?.size === "number" ? tier.tier.size : Number.POSITIVE_INFINITY;
}

// The long-context price for this input: the highest catalog tier below it, or `context_over_200k` when the model lists no tier; in: resolveEffectivePricing, out: the prices and their label, or undefined for the base prices.
function longContextPrice(
  spec: ModelSpec | undefined,
  inputTokens: number
): { prices: PriceTier; label: string } | undefined {
  const listed: unknown = spec?.cost?.tiers;
  const tiers = (Array.isArray(listed) ? (listed as PriceTier[]) : []).filter((t) => {
    const type = String(t?.tier?.type ?? "").toLowerCase();
    return Number.isFinite(tierSize(t)) && (!type || type.includes("context"));
  });
  if (tiers.length > 0) {
    const [highest] = tiers.filter((t) => tierSize(t) < inputTokens).sort((a, b) => tierSize(b) - tierSize(a));
    return highest ? { prices: highest, label: `tiers:${tierSize(highest)}` } : undefined;
  }
  const over = spec?.cost?.context_over_200k as PriceTier | undefined;
  if (inputTokens <= 200_000 || !over || !(over.input || over.output || over.cache_read)) return undefined;
  return { prices: over, label: "context_over_200k" };
}

/**
 * Resolves effective per-1M pricing for a usage snapshot: a long-context price (`longContextPrice`) when the input is
 * large enough for one, else `pricing.*`, else the catalog's own `cost.*` (a registered spec may carry only one of them).
 */
// Cache prices stay undefined when the catalog has none: priceUsage then bills those tokens at the input rate (never free).
function resolveEffectivePricing(
  spec: ModelSpec | undefined,
  inputTokens: number
): {
  input: number;
  output: number;
  cacheRead: number | undefined;
  cacheWrite: number | undefined;
  audio: number;
  tier: string;
} {
  const base = {
    input: spec?.pricing?.inputPerMillion ?? (spec?.cost?.input as number | undefined) ?? 0,
    output: spec?.pricing?.outputPerMillion ?? (spec?.cost?.output as number | undefined) ?? 0,
    cacheRead: spec?.pricing?.cacheReadPerMillion ?? (spec?.cost?.cache_read as number | undefined),
    cacheWrite: spec?.pricing?.cacheWritePerMillion ?? (spec?.cost?.cache_write as number | undefined),
    audio:
      spec?.pricing?.inputAudioPerMillion ?? (spec?.cost as { input_audio?: number } | undefined)?.input_audio ?? 0,
  };
  const long = longContextPrice(spec, inputTokens);
  if (!long) return { ...base, tier: "base" };
  return {
    input: long.prices.input ?? base.input,
    output: long.prices.output ?? base.output,
    cacheRead: long.prices.cache_read ?? base.cacheRead,
    cacheWrite: long.prices.cache_write ?? base.cacheWrite,
    audio: base.audio,
    tier: long.label,
  };
}

// True when `spec` declares at least one finite price field (including explicit 0 for free/local models); in: priceUsage, out: boolean.
function hasCatalogPrice(spec: ModelSpec, inputTokens: number): boolean {
  const isNum = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
  const p = spec.pricing;
  const c = spec.cost;
  const long = longContextPrice(spec, inputTokens)?.prices;
  return (
    isNum(p?.inputPerMillion) ||
    isNum(p?.outputPerMillion) ||
    isNum(p?.cacheReadPerMillion) ||
    isNum(p?.cacheWritePerMillion) ||
    isNum(p?.inputAudioPerMillion) ||
    isNum(c?.input) ||
    isNum(c?.output) ||
    isNum(c?.cache_read) ||
    isNum(c?.cache_write) ||
    isNum((c as { input_audio?: unknown } | undefined)?.input_audio) ||
    isNum(long?.input) ||
    isNum(long?.output) ||
    isNum(long?.cache_read) ||
    isNum(long?.cache_write)
  );
}

/**
 * Prices one usage snapshot with integer micro-USD accumulation.
 *
 * - A provider-reported `usage.cost.totalCost` (a number, 0 included: free or cached) wins (source `provider`).
 * - Else catalog pricing via `resolveEffectivePricing` (source `catalog`).
 * - Else returns `undefined` (source `unknown` is implicit) — unknown stays
 *   unknown, never a fabricated 0 object.
 * - Audio input tokens (`usage.inputDetails?.audioTokens`, or legacy
 *   `usage.inputAudioTokens` / `usage.audioTokens`) are treated as a subset of
 *   fresh input and billed at `pricing.inputAudioPerMillion` /
 *   `cost.input_audio` when the model has an audio price (separately itemized
 *   in `breakdown.audioMicroUSD`, included in `inputCost`).
 * - `opts.serviceTier` (`flex` 0.5x, `priority` 2x, estimates) scales the
 *   catalog total; provider-reported costs are never rescaled.
 * - Cache reads and writes are subsets of the input tokens; a missing cache price bills at the input rate.
 */
export function priceUsage(
  usage: TokenUsage,
  spec?: ModelSpec,
  opts?: { serviceTier?: ServiceTier | string; modelId?: string }
): PricedCost | undefined {
  const reported = usage?.cost;
  if (reported && typeof reported.totalCost === "number" && reported.totalCost >= 0) {
    const micro = (d?: number): number => (typeof d === "number" && d > 0 ? Math.round(d * 1_000_000) : 0);
    const inputMicroUSD = micro(reported.inputCost);
    const outputMicroUSD = micro(reported.outputCost);
    const cacheReadMicroUSD = micro(reported.cacheReadCost);
    const cacheWriteMicroUSD = micro(reported.cacheWriteCost);
    const totalMicroUSD = Math.round(reported.totalCost * 1_000_000);
    return {
      inputCost: reported.inputCost,
      outputCost: reported.outputCost,
      cacheReadCost: reported.cacheReadCost,
      cacheWriteCost: reported.cacheWriteCost,
      totalCost: reported.totalCost,
      source: "provider",
      breakdown: {
        inputMicroUSD,
        outputMicroUSD,
        cacheReadMicroUSD,
        cacheWriteMicroUSD,
        audioMicroUSD: 0,
        totalMicroUSD,
        tier: "provider-reported",
        serviceTierMultiplier: 1,
      },
    };
  }
  if (!spec) return undefined;
  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  const cachedTokens = usage.cachedTokens ?? usage.cacheReadTokens ?? 0;
  const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
  const audioTokens =
    usage.inputDetails?.audioTokens ??
    (usage as { inputAudioTokens?: unknown }).inputAudioTokens ??
    (usage as { audioTokens?: unknown }).audioTokens ??
    0;
  const audioCount =
    typeof audioTokens === "number" && Number.isFinite(audioTokens) && audioTokens > 0 ? Math.round(audioTokens) : 0;
  if (!hasCatalogPrice(spec, inputTokens)) return undefined;
  const pricing = resolveEffectivePricing(spec, inputTokens);
  const { multiplier, tier: serviceTier } = serviceTierMultiplier(opts?.serviceTier, opts?.modelId ?? spec?.id);
  // Cache reads and writes are both a SUBSET of the input tokens (OpenRouter `prompt_tokens` includes them), so the
  // plain input rate applies only to what is neither read from nor written to the cache.
  const freshInput = Math.max(0, inputTokens - cachedTokens - cacheWriteTokens);
  const billedAudio = pricing.audio > 0 ? Math.min(audioCount, freshInput) : 0;
  const freshTextInput = freshInput - billedAudio;
  // Integer micro-USD accumulation: microUSD = tokens * pricePerMillion
  // ($P per 1M tokens == $P/1e6 per token == P micro-USD per token).
  // A catalog entry without a cache price bills those tokens at the input rate: cache reads/writes are never free.
  const inputMicroUSD = Math.round(freshTextInput * pricing.input * multiplier);
  const cacheReadMicroUSD = Math.round(cachedTokens * (pricing.cacheRead ?? pricing.input) * multiplier);
  const cacheWriteMicroUSD = Math.round(cacheWriteTokens * (pricing.cacheWrite ?? pricing.input) * multiplier);
  const outputMicroUSD = Math.round(outputTokens * pricing.output * multiplier);
  const audioMicroUSD = Math.round(billedAudio * pricing.audio * multiplier);
  const totalMicroUSD = inputMicroUSD + cacheReadMicroUSD + cacheWriteMicroUSD + outputMicroUSD + audioMicroUSD;
  return {
    inputCost: toDollars(inputMicroUSD + audioMicroUSD),
    outputCost: toDollars(outputMicroUSD),
    cacheReadCost: toDollars(cacheReadMicroUSD),
    cacheWriteCost: toDollars(cacheWriteMicroUSD),
    totalCost: toDollars(totalMicroUSD),
    source: "catalog",
    breakdown: {
      inputMicroUSD,
      outputMicroUSD,
      cacheReadMicroUSD,
      cacheWriteMicroUSD,
      audioMicroUSD,
      totalMicroUSD,
      tier: pricing.tier,
      serviceTierMultiplier: multiplier,
      ...(serviceTier ? { serviceTier } : {}),
    },
  };
}
