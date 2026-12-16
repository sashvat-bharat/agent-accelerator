/** Final outcome of one attempt inside a tool call. */
export type ToolAttemptStatus = "ok" | "error" | "timeout" | "aborted" | "stopped";

/** Timing recorded for one execution attempt of a tool call. */
export interface ToolAttemptTiming {
  /** 1-based attempt number. */
  attempt: number;
  /** Wall-clock timestamp (ms) when this attempt started. */
  startedAt: number;
  /** Monotonic duration (ms) of this attempt. */
  durationMs: number;
  /** How this attempt settled. */
  status: ToolAttemptStatus;
}

/** Final outcome of a tool call after validation, hooks, and retries. */
export type ToolCallStatus =
  | "succeeded"
  | "failed"
  | "timed_out"
  | "aborted"
  | "blocked"
  | "stopped"
  | "background_started";

/** Full timing breakdown for a single tool call, including hooks, semaphore wait, and attempts. */
export interface ToolCallTimingTrace {
  id: string;
  name: string;
  startedAt: number;
  endedAt: number;
  /** Total wall/monotonic time (ms) from dispatch to settled result. */
  durationMs: number;
  beforeToolHookMs?: number;
  /** Time (ms) spent waiting for the global or per-tool concurrency semaphore. */
  concurrencyWaitMs?: number;
  afterToolHookMs?: number;
  attempts: ToolAttemptTiming[];
  status: ToolCallStatus;
  /** Background task id when this tool call launched or steered a background sub-agent. */
  backgroundTaskId?: string;
}

/** Timing reference linking a parent turn to a sub-agent execution. */
export interface SubagentTimingRef {
  workerId: string;
  taskId?: string;
  name: string;
  startedAt: number;
  endedAt?: number;
  /** Time (ms) spent by the parent launching or steering the worker. */
  launchDurationMs: number;
  /** Total duration (ms) of the sub-agent run once settled. */
  durationMs?: number;
  thinkingMs?: number;
  outputMs?: number;
  toolsMs?: number;
  status: "running" | "completed" | "failed" | "cancelled";
}

/** Timing breakdown for a single model-and-tools turn inside a run. */
export interface TurnTimingTrace {
  /** 1-based turn number within the run. */
  turn: number;
  startedAt: number;
  endedAt: number;
  /** Total duration (ms) of this turn from start to completion. */
  durationMs: number;
  beforeRequestHookMs?: number;
  /** Time (ms) waiting for a provider concurrency slot before the request began. */
  concurrencyWaitMs?: number;
  /** Total duration (ms) of the provider request while holding the slot. */
  providerRequestMs?: number;
  /** Time (ms) from request dispatch to the first response chunk or reply. */
  firstByteMs?: number;
  /** Time (ms) spent generating reasoning/thinking tokens. */
  thinkingMs?: number;
  /** Time (ms) spent generating assistant text or tool-call output tokens. */
  outputMs?: number;
  /** Total duration (ms) of the turn's tool execution batch, if tools ran. */
  toolBatchMs?: number;
  onYieldHookMs?: number;
  persistMs?: number;
  tools: ToolCallTimingTrace[];
  subagents: SubagentTimingRef[];
}

/**
 * How long one piece of work took from its first prompt to its final answer, across every run it needed: the run that
 * took the prompt, the time the agent waited while background sub-agents worked, and the wake run that wrote the answer.
 * `RunTimingTrace.durationMs` covers one run only; this is the figure to show as "worked for ...". It uses the wall clock,
 * so it survives a restart (and counts the time the program was down).
 */
export interface WorkTimingTrace {
  /** Run id of the first run of this piece of work: every run that belongs to it carries the same `id`. */
  id: string;
  /** Wall-clock ms when the work started (the moment its first prompt arrived). */
  startedAt: number;
  /** Wall-clock ms when the work ended. Unset while it still goes on (background sub-agents running, or more prompts waiting). */
  endedAt?: number;
  /** Elapsed ms from `startedAt` to `endedAt`: "worked for". Unset while the work still goes on. */
  durationMs?: number;
  /** Ms spent inside runs so far. */
  activeMs: number;
  /** Ms of `durationMs` that no run was going: the agent was waiting for background sub-agents. Set when the work ended. */
  waitingMs?: number;
  /** How many runs the work took so far. */
  runs: number;
}

/** Complete timing trace for one Agent run, persisted with session run history. */
export interface RunTimingTrace {
  runId?: string;
  sessionId?: string;
  startedAt: number;
  endedAt: number;
  /** Total run duration (ms) from start to finish. */
  durationMs: number;
  /** Pre-loop setup time (ms): catalog check, model resolution, thinking check, and turn preparation. */
  setupMs?: number;
  totalLlmMs: number;
  totalConcurrencyWaitMs: number;
  totalFirstByteMs: number;
  totalThinkingMs: number;
  totalOutputMs: number;
  totalToolsMs: number;
  totalSubagentsMs: number;
  totalHookMs: number;
  totalPersistMs: number;
  turns: TurnTimingTrace[];
  /** The piece of work this run belongs to (see {@link WorkTimingTrace}): `work.durationMs` is the whole time, `durationMs` above only this run. */
  work?: WorkTimingTrace;
}
