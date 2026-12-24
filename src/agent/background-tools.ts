/**
 * The calls of `background: true` tools one Agent still has running: each gets a task id, and its result is delivered
 * like a sub-agent's answer, to the session whose run made the call.
 */
import { fillPrompt, type Prompts } from "../prompts/prompts.ts";
import type { BackgroundToolTask } from "../tools/executor.ts";
import type { ToolResultRecord } from "../types/tool.ts";
import { safeStringify } from "../utils/serialization.ts";
import { createTrackingId } from "../utils/session.ts";
import type { WakeDeliveryItem } from "./background-wake.ts";

interface RunningTool {
  sessionId: string;
  cancel: (reason: string) => void;
  /** Settles when the call has ended and its result was handed on. */
  ended: Promise<void>;
}

export class BackgroundTools {
  private readonly running = new Map<string, RunningTool>();

  constructor(
    private readonly prompts: Prompts,
    private readonly deliver: (item: WakeDeliveryItem) => void
  ) {}

  /** True while a call is running. */
  get active(): boolean {
    return this.running.size > 0;
  }

  /** Takes over one started call: its result is delivered to `sessionId` when it ends, unless it is cancelled first. Returns the task id. */
  start(call: { id: string; name: string }, sessionId: string, task: BackgroundToolTask): string {
    const taskId = `${call.name.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 48)}-${createTrackingId().slice(0, 12)}`;
    const entry: RunningTool = { sessionId, cancel: task.cancel, ended: Promise.resolve() };
    this.running.set(taskId, entry);
    entry.ended = task.done.then(
      (result) => this.finish(taskId, call, result),
      (err) => this.finish(taskId, call, { result: String(err?.message ?? err), isError: true })
    );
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
    this.deliver({
      taskId,
      workerId: call.id,
      workerName: call.name,
      kind: "tool",
      status: result.isError ? "failed" : "completed",
      message: result.isError
        ? fillPrompt(this.prompts.backgroundFailed, { tool: call.name, id: taskId, reason: text })
        : fillPrompt(this.prompts.backgroundFinished, { tool: call.name, id: taskId, text }),
      sessionId: entry.sessionId,
    });
  }

  /** Stops the calls of one session (no session: all of them). Their results are never delivered. */
  cancel(reason: string, sessionId?: string): void {
    for (const [taskId, entry] of this.running) {
      if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
      this.running.delete(taskId);
      entry.cancel(reason);
    }
  }

  /** Resolves once no call is running. */
  async wait(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running.values()].map((entry) => entry.ended));
  }
}
