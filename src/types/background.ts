import type { SubAgentExecutionMetadata } from "./response.ts";
import type { RunTimingTrace } from "./timing.ts";

/** Whether a background task came from a dynamic worker, a fixed sub-agent or a `background: true` tool call. */
export type BackgroundTaskKind = "dynamic" | "fixed" | "tool";

/** Persisted lifecycle status of one background sub-agent task. */
export type BackgroundTaskStatus = "running" | "completed" | "failed" | "delivered" | "cancelled";

/** One steer message sent to an active background sub-agent mid-run. */
export interface BackgroundTaskSteer {
  text: string;
  at: number;
}

/** Final text and optional worker metadata captured when a background task finishes. */
export interface BackgroundTaskResult {
  text: string;
  metadata?: SubAgentExecutionMetadata;
}

/** Durable on-disk state for one background task (`<session>/background/<taskId>.json`). A tool call's `workerId` is the call's id, its `workerName` the tool and its `task` the arguments as JSON. */
export interface BackgroundTaskRecord {
  version: 1;
  id: string;
  kind: BackgroundTaskKind;
  workerId: string;
  workerName: string;
  workerSessionId: string;
  callId?: string;
  parentRunId?: string;
  /** Set when a named session's run started the task: its result goes to that session only. */
  sessionId?: string;
  task: string;
  /** The worker's last run before this task ("" for none): after a crash, a task whose own run was never saved starts afresh. */
  priorRunId?: string;
  instructions?: string;
  tools?: string[];
  wake?: boolean;
  status: BackgroundTaskStatus;
  steers: BackgroundTaskSteer[];
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  deliveredAt?: number;
  result?: BackgroundTaskResult;
  error?: string;
  timing?: RunTimingTrace;
}
