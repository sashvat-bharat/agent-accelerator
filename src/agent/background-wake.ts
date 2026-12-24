import { fillPrompt, type Prompts } from "../prompts/prompts.ts";
import type { BackgroundTaskStore } from "../session/background.ts";
import type { AssistantMessageEventStream } from "../streaming/event-stream.ts";
import { telemetryBus } from "../telemetry.ts";
import type { BackgroundWakeInfo } from "../types/agent.ts";
import type { SubAgentExecutionMetadata } from "../types/response.ts";
import type { WorkerCompletionEvent } from "./workers.ts";

/** One completed or failed background worker payload awaiting delivery to its parent agent. */
export interface WakeDeliveryItem {
  taskId: string;
  workerId: string;
  workerName: string;
  /** `"tool"`: a `background: true` tool call; `workerId` is then the call's id and `workerName` the tool's. */
  kind: "dynamic" | "fixed" | "tool";
  status: "completed" | "failed";
  message: string;
  /** A sub-agent's usage and trace; a tool has none. */
  metadata?: SubAgentExecutionMetadata;
  /** The session whose run started the worker: the only one the result is delivered to. */
  sessionId: string;
}

/** Minimal surface `BackgroundWakeController` requires from its host `Agent`. */
export interface BackgroundWakeHost {
  readonly sessionId: string;
  readonly isClosed: boolean;
  /** False for a worker whose task is over (or a copy the SDK did not start): answers of workers it started are dropped. */
  readonly takesResults: boolean;
  readonly prompts: Prompts;
  /** The session of the run in flight, or undefined when no run is active. */
  readonly activeRunSession: string | undefined;
  backgroundStore(): BackgroundTaskStore | undefined;
  /** Puts a result into the run in flight of `sessionId`, false when it cannot join it. `injected` runs once it is in the history, `missed` when the run ends without it. */
  injectBusyCompletion(prompt: string, sessionId: string, on: { injected: () => void; missed: () => void }): boolean;
  /** Writes the conversation now, false when it could not be written. */
  saveNow(): boolean;
  startWakeTurn(
    prompt: string,
    metadata: SubAgentExecutionMetadata[],
    info: BackgroundWakeInfo
  ): AssistantMessageEventStream;
}

// Formats a worker completion or failure using the agent's configured templates; in: completion fields + prompts, out: appended user message text.
export function formatBackgroundDelivery(
  prompts: Prompts,
  input: { workerId: string; text: string; error?: string }
): string {
  return input.error
    ? fillPrompt(prompts.workerFailed, { id: input.workerId, reason: input.error })
    : fillPrompt(prompts.workerReplied, { id: input.workerId, text: input.text });
}

/**
 * Coalesces settled background sub-agent deliveries and automatically wakes an idle parent Agent
 * with a cache-preserving appended user turn (or injects into `steerInbox` when busy). A result only
 * ever goes to the session that started its worker; while another session's run is active it waits.
 */
export class BackgroundWakeController {
  private readonly pending: WakeDeliveryItem[] = [];
  private wakeScheduled = false;
  private activeWakePromise: Promise<unknown> | undefined;

  constructor(private readonly host: BackgroundWakeHost) {}

  /** True while deliveries are queued for the next microtask or an auto-wake stream is still running. */
  hasPending(): boolean {
    return this.pending.length > 0 || this.wakeScheduled || this.activeWakePromise !== undefined;
  }

  /** True while results for the Agent's own session wait to be injected or to start a wake turn (not counting a wake turn that already runs). */
  hasQueuedDelivery(): boolean {
    return this.pending.some((item) => item.sessionId === this.host.sessionId);
  }

  /** Delivers results that waited for another session's run to end; the Agent calls it when it goes idle. */
  flushWaiting(): void {
    if (this.pending.length > 0) this.scheduleFlush();
  }

  /** Cancels queued undelivered wakes (used by `close()` and `importSession()`). */
  cancelPending(): void {
    this.pending.length = 0;
    this.wakeScheduled = false;
  }

  /** Drops the results still waiting for one session (used by `reset()`). */
  dropSession(sessionId: string): void {
    const rest = this.pending.filter((item) => item.sessionId !== sessionId);
    this.pending.length = 0;
    this.pending.push(...rest);
  }

  /** Handles one settled worker event from `WorkerRegistry.onCompletion`. */
  handleWorkerCompletion(event: WorkerCompletionEvent): void {
    if (event.cancelled || this.host.isClosed || !this.host.takesResults) return;
    if (event.wake !== true) return;
    const message = formatBackgroundDelivery(this.host.prompts, {
      workerId: event.reply.id,
      text: event.reply.text,
      error: event.reply.error,
    });
    this.deliverItems([
      {
        taskId: event.taskId,
        workerId: event.reply.id,
        workerName: event.workerName,
        kind: event.kind,
        status: event.reply.error ? "failed" : "completed",
        message,
        metadata: event.reply.metadata,
        sessionId: event.sessionId ?? this.host.sessionId,
      },
    ]);
  }

  /** Enqueues one or more finished task payloads for immediate busy injection or coalesced idle wake-up. */
  deliverItems(items: readonly WakeDeliveryItem[]): void {
    if (this.host.isClosed || items.length === 0) return;
    const rest = this.injectIntoActiveRun(items);
    if (rest.length === 0) return;
    this.pending.push(...rest);
    this.scheduleFlush();
  }

  // Runs `flushWake` once on the next microtask, however many deliveries arrive before it; in: deliverItems/flushWaiting, out: one queued flush.
  private scheduleFlush(): void {
    if (this.wakeScheduled) return;
    this.wakeScheduled = true;
    queueMicrotask(() => this.flushWake());
  }

  // Puts the results that belong to the run in flight into its steer inbox; in: deliveries, out: the ones still to deliver.
  private injectIntoActiveRun(items: readonly WakeDeliveryItem[]): WakeDeliveryItem[] {
    const session = this.host.activeRunSession;
    const mine = items.filter((item) => item.sessionId === session);
    if (session === undefined || mine.length === 0) return [...items];
    const prompt = mine.map((item) => item.message).join("\n\n");
    const taken = this.host.injectBusyCompletion(prompt, session, {
      injected: () => this.markDelivered(mine),
      // The next waiting prompt starts first, so the result can join that run; with none it gets a turn of its own.
      missed: () => {
        this.pending.push(...mine);
        queueMicrotask(() => this.scheduleFlush());
      },
    });
    if (!taken) return [...items];
    return items.filter((item) => item.sessionId !== session);
  }

  // Marks the task records of results that are in the conversation, after it is saved: a crash in between delivers them again instead of losing them; in: delivered items, out: updated BackgroundTaskStore records.
  private markDelivered(items: readonly WakeDeliveryItem[]): void {
    const store = this.host.backgroundStore();
    if (!store || !this.host.saveNow()) return;
    const now = Date.now();
    for (const item of items) {
      try {
        store.markDelivered(item.taskId, now);
      } catch {
        // why: missing or externally cleaned task record must not break wake delivery.
      }
    }
  }

  // Drains queued deliveries into the active run of their session, or starts one combined wake turn per session if idle; in: queueMicrotask, out: wake stream.
  private flushWake(): void {
    this.wakeScheduled = false;
    if (this.host.isClosed || !this.host.takesResults || this.pending.length === 0) {
      this.pending.length = 0;
      return;
    }
    const rest = this.injectIntoActiveRun(this.pending.splice(0));
    const first = rest[0];
    if (!first) return;
    // Another session's run is active: no second run beside it; `flushWaiting` comes back when the agent is idle.
    if (this.host.activeRunSession !== undefined) {
      this.pending.push(...rest);
      return;
    }
    const sessionId = first.sessionId;
    const batch = rest.filter((item) => item.sessionId === sessionId);
    this.pending.push(...rest.filter((item) => item.sessionId !== sessionId));
    const info: BackgroundWakeInfo = {
      taskId: first.taskId,
      workerId: first.workerId,
      workerName: first.workerName,
      kind: first.kind,
      status: first.status,
      taskIds: batch.map((b) => b.taskId),
      sessionId,
    };
    const prompt = batch.map((b) => b.message).join("\n\n");
    telemetryBus.emit({
      code: "agent.background_wake",
      message: `[Agent Accelerator] waking idle agent ${sessionId} for ${batch.length} completed background task(s)`,
      data: {
        sessionId,
        workerId: info.workerId,
        taskId: info.taskId,
        taskIds: info.taskIds,
        kind: info.kind,
        status: info.status,
      },
    });
    try {
      const stream = this.host.startWakeTurn(
        prompt,
        batch.flatMap((b) => (b.metadata ? [b.metadata] : [])),
        info
      );
      this.markDelivered(batch);
      const tracked = stream.result().catch((err) => {
        telemetryBus.emitWarning(
          "agent.background_wake_failed",
          `[Agent Accelerator] Background wake turn for ${sessionId} failed: ${err instanceof Error ? err.message : String(err)}`,
          { sessionId, taskIds: info.taskIds }
        );
      });
      this.activeWakePromise = tracked;
      void tracked.finally(() => {
        if (this.activeWakePromise === tracked) this.activeWakePromise = undefined;
      });
    } catch (err) {
      telemetryBus.emitWarning(
        "agent.background_wake_failed",
        `[Agent Accelerator] Failed to start background wake turn for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
        { sessionId, taskIds: info.taskIds }
      );
      this.flushWaiting(); // results of other sessions must not wait on a turn that never started
    }
  }
}
