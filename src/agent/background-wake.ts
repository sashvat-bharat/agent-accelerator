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
  kind: "dynamic" | "fixed";
  status: "completed" | "failed";
  message: string;
  metadata: SubAgentExecutionMetadata;
}

/** Minimal surface `BackgroundWakeController` requires from its host `Agent`. */
export interface BackgroundWakeHost {
  readonly sessionId: string;
  readonly isClosed: boolean;
  readonly isWorker: boolean;
  readonly prompts: Prompts;
  readonly hasActiveDefaultRun: boolean;
  backgroundStore(): BackgroundTaskStore | undefined;
  injectBusyCompletion(prompt: string): boolean;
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
 * with a cache-preserving appended user turn (or injects into `steerInbox` when busy).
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

  /** True while settled deliveries wait to be injected or to start a wake turn (not counting a wake turn that already runs). */
  hasQueuedDelivery(): boolean {
    return this.pending.length > 0 || this.wakeScheduled;
  }

  /** Cancels queued undelivered wakes (used by `close()` and `importSession()`). */
  cancelPending(): void {
    this.pending.length = 0;
    this.wakeScheduled = false;
  }

  /** Handles one settled worker event from `WorkerRegistry.onCompletion`. */
  handleWorkerCompletion(event: WorkerCompletionEvent): void {
    if (event.cancelled || this.host.isClosed || this.host.isWorker) return;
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
      },
    ]);
  }

  /** Enqueues one or more finished task payloads for immediate busy injection or coalesced idle wake-up. */
  deliverItems(items: readonly WakeDeliveryItem[]): void {
    if (this.host.isClosed || items.length === 0) return;
    if (this.host.hasActiveDefaultRun) {
      const prompt = items.map((i) => i.message).join("\n\n");
      if (this.host.injectBusyCompletion(prompt)) {
        this.markDelivered(items);
        return;
      }
    }
    this.pending.push(...items);
    if (!this.wakeScheduled) {
      this.wakeScheduled = true;
      queueMicrotask(() => this.flushWake());
    }
  }

  // Marks every delivered background task record on disk cleanly without throwing; in: delivered items, out: updated BackgroundTaskStore records.
  private markDelivered(items: readonly WakeDeliveryItem[]): void {
    const store = this.host.backgroundStore();
    if (!store) return;
    const now = Date.now();
    for (const item of items) {
      try {
        store.markDelivered(item.taskId, now);
      } catch {
        // why: missing or externally cleaned task record must not break wake delivery.
      }
    }
  }

  // Drains queued deliveries into the active steerInbox if busy or starts one combined wake turn if idle; in: queueMicrotask, out: wake stream.
  private flushWake(): void {
    this.wakeScheduled = false;
    if (this.host.isClosed || this.pending.length === 0) {
      this.pending.length = 0;
      return;
    }
    const batch = this.pending.splice(0);
    if (this.host.hasActiveDefaultRun) {
      const prompt = batch.map((b) => b.message).join("\n\n");
      if (this.host.injectBusyCompletion(prompt)) {
        this.markDelivered(batch);
        return;
      }
    }
    const first = batch[0];
    if (!first) return;
    const info: BackgroundWakeInfo = {
      taskId: first.taskId,
      workerId: first.workerId,
      workerName: first.workerName,
      kind: first.kind,
      status: first.status,
      taskIds: batch.map((b) => b.taskId),
    };
    const prompt = batch.map((b) => b.message).join("\n\n");
    telemetryBus.emit({
      code: "agent.background_wake",
      message: `[Agent Accelerator] waking idle agent ${this.host.sessionId} for ${batch.length} completed background task(s)`,
      data: {
        sessionId: this.host.sessionId,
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
        batch.map((b) => b.metadata),
        info
      );
      this.markDelivered(batch);
      const tracked = stream.result().catch((err) => {
        telemetryBus.emitWarning(
          "agent.background_wake_failed",
          `[Agent Accelerator] Background wake turn for ${this.host.sessionId} failed: ${err instanceof Error ? err.message : String(err)}`,
          { sessionId: this.host.sessionId, taskIds: info.taskIds }
        );
      });
      this.activeWakePromise = tracked;
      void tracked.finally(() => {
        if (this.activeWakePromise === tracked) this.activeWakePromise = undefined;
      });
    } catch (err) {
      telemetryBus.emitWarning(
        "agent.background_wake_failed",
        `[Agent Accelerator] Failed to start background wake turn for ${this.host.sessionId}: ${err instanceof Error ? err.message : String(err)}`,
        { sessionId: this.host.sessionId, taskIds: info.taskIds }
      );
    }
  }
}
