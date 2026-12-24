/**
 * The calls of `background: true` tools one Agent still has running: each gets a task id, and its result is delivered
 * like a sub-agent's answer, to the session whose run made the call. A call of the Agent's own saved session has a task
 * record, so a restart knows about it.
 */
import { fillPrompt, type Prompts } from "../prompts/prompts.ts";
import { writeTaskRecord, type BackgroundTaskStore } from "../session/background.ts";
import type { BackgroundToolTask } from "../tools/executor.ts";
import type { BackgroundToolCall, ToolResultRecord } from "../types/tool.ts";
import { noop } from "../utils/noop.ts";
import { safeStringify } from "../utils/serialization.ts";
import { createTrackingId } from "../utils/session.ts";
import type { WakeDeliveryItem } from "./background-wake.ts";

interface RunningTool {
  call: BackgroundToolCall;
  cancel: (reason: string) => void;
  /** Settles when the call has ended and its result was handed on, or was cancelled. */
  ended: Promise<void>;
  release: () => void;
  /** Where its record is, when it has one. Kept here: the Agent may move to another session meanwhile. */
  store?: BackgroundTaskStore;
}

/** One ended (or interrupted) call as the message its session gets; in: a finished call or a saved record, out: the delivery. */
export function toolDelivery(
  prompts: Prompts,
  call: { taskId: string; callId: string; name: string; text: string; failed: boolean; sessionId: string }
): WakeDeliveryItem {
  const { taskId, name, text } = call;
  return {
    taskId,
    workerId: call.callId,
    workerName: name,
    kind: "tool",
    status: call.failed ? "failed" : "completed",
    message: call.failed
      ? fillPrompt(prompts.backgroundFailed, { tool: name, id: taskId, reason: text })
      : fillPrompt(prompts.backgroundFinished, { tool: name, id: taskId, text }),
    sessionId: call.sessionId,
  };
}

export class BackgroundTools {
  private readonly running = new Map<string, RunningTool>();

  constructor(
    private readonly prompts: Prompts,
    private readonly deliver: (item: WakeDeliveryItem) => void,
    /** The record store of a session, when its tasks are saved. */
    private readonly storeFor: (sessionId: string) => BackgroundTaskStore | undefined,
    private readonly onWriteError: (error: unknown) => void
  ) {}

  /** True while a call is running. */
  get active(): boolean {
    return this.running.size > 0;
  }

  /** True while a call of this session is running. */
  activeFor(sessionId: string): boolean {
    for (const entry of this.running.values()) if (entry.call.sessionId === sessionId) return true;
    return false;
  }

  /** The running calls, oldest first, as copies. */
  list(): BackgroundToolCall[] {
    return [...this.running.values()].map((entry) => structuredClone(entry.call));
  }

  /** Takes over one started call: its result is delivered to `sessionId` when it ends, unless it is cancelled first. `recovered` is the task id of a call taken up again after a restart. Returns the task id. */
  start(
    call: { id: string; name: string; arguments?: unknown },
    sessionId: string,
    task: BackgroundToolTask,
    recovered?: string
  ): string {
    const taskId =
      recovered ?? `${call.name.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 48)}-${createTrackingId().slice(0, 12)}`;
    const store = this.storeFor(sessionId);
    if (store && recovered === undefined) {
      this.record(taskId, () =>
        store.create({
          id: taskId,
          kind: "tool",
          workerId: call.id,
          workerName: call.name,
          workerSessionId: sessionId,
          callId: call.id,
          task: safeStringify(call.arguments ?? {}),
          wake: true,
        })
      );
    }
    let release: () => void = noop;
    const ended = new Promise<void>((resolve) => (release = resolve));
    const info: BackgroundToolCall = {
      taskId,
      toolName: call.name,
      callId: call.id,
      sessionId,
      startedAt: Date.now(),
      arguments: call.arguments ?? {},
    };
    this.running.set(taskId, { call: info, cancel: task.cancel, ended, release, ...(store ? { store } : {}) });
    void task.done
      .then(
        (result) => this.finish(taskId, call, result),
        (err) => this.finish(taskId, call, { result: String(err?.message ?? err), isError: true })
      )
      .finally(release);
    return taskId;
  }

  // Hands one ended call's result on as a message for its session; a cancelled call is gone already and says nothing; in: start, out: deliver.
  private finish(
    taskId: string,
    call: { id: string; name: string },
    result: Pick<ToolResultRecord, "result" | "isError">
  ): void {
    const entry = this.running.get(taskId);
    if (!entry) return;
    this.running.delete(taskId);
    const text = typeof result.result === "string" ? result.result : safeStringify(result.result);
    const failed = result.isError === true;
    const { store } = entry;
    const { sessionId } = entry.call;
    if (store) {
      this.record(taskId, () =>
        failed ? store.markFailed(taskId, text, { result: { text } }) : store.markCompleted(taskId, { text })
      );
    }
    this.deliver(toolDelivery(this.prompts, { taskId, callId: call.id, name: call.name, text, failed, sessionId }));
  }

  // Writes one record, never failing the call over it; in: start, finish and cancel.
  private record(taskId: string, write: Parameters<typeof writeTaskRecord>[1]): void {
    writeTaskRecord(taskId, write, this.onWriteError);
  }

  /** Stops the calls of one session (no session: all of them). Their results are never delivered. */
  cancel(reason: string, sessionId?: string): void {
    for (const [taskId, entry] of this.running) {
      if (sessionId === undefined || entry.call.sessionId === sessionId) this.stop(taskId, reason);
    }
  }

  /** Stops one call; false when no call with this task id is running. */
  stop(taskId: string, reason: string): boolean {
    const entry = this.running.get(taskId);
    if (!entry) return false;
    this.running.delete(taskId);
    const { store } = entry;
    if (store) this.record(taskId, () => store.markCancelled(taskId, { error: reason }));
    entry.cancel(reason);
    entry.release(); // a tool that ignores its signal must not keep anyone waiting
    return true;
  }

  /** Resolves once no call is running. */
  async wait(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running.values()].map((entry) => entry.ended));
  }
}
