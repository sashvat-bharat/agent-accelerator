// One worker's task, from its first turn until nothing it started is still out: the workers it starts answer into it, so
// its own answer is the one it gives after reading theirs.
import type { AgentResponse } from "../types/response.ts";
import type { TokenUsage } from "../types/core.ts";
import type { Message } from "../types/message.ts";
import { abortErrorFor } from "../types/errors.ts";
import { raceAbort } from "../utils/abort.ts";
import { noop } from "../utils/noop.ts";
import type { Agent } from "./agent.ts";
import type { WorkerRunResult } from "./delegation.ts";
import { accumulateUsage, endsWithStop } from "./loop.ts";

/** The last answer in a worker's history (its text, and a `ctx.stop`), or undefined when the history does not end with one. */
export function savedAnswer(messages: Message[]): WorkerRunResult | undefined {
  const stopped = endsWithStop(messages);
  let i = messages.length - 1;
  while (stopped && messages[i]?.role === "tool") i--;
  const last = messages[i];
  if (!last || last.role !== "assistant") return undefined;
  const text =
    typeof last.content === "string"
      ? last.content
      : last.content.map((p) => (p.type === "text" ? p.text : "")).join("");
  return stopped ? { text, finishReason: "stopped" } : { text };
}

// Adds a later turn of the same task to what it has so far: the later turn's facts, the spending and calls of both.
function addTurn(sum: WorkerRunResult, turn: WorkerRunResult): WorkerRunResult {
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  if (sum.usage) accumulateUsage(usage, sum.usage);
  if (turn.usage) accumulateUsage(usage, turn.usage);
  return {
    text: turn.text,
    model: turn.model,
    provider: turn.provider,
    finishReason: turn.finishReason,
    responseId: turn.responseId,
    thinking: turn.thinking,
    raw: turn.raw,
    timing: turn.timing ?? sum.timing,
    usage,
    turns: (sum.turns ?? 0) + (turn.turns ?? 0),
    toolCalls: [...(sum.toolCalls ?? []), ...(turn.toolCalls ?? [])],
  };
}

/** Collects every turn of one task of a worker. Make it before the first turn starts and `close()` it however the task ends. */
export class WorkerRun {
  private readonly turns = new Set<AgentResponse>();
  private readonly steers: string[] = [];
  private first: Promise<unknown> | undefined;
  private failure: { error: unknown } | undefined;
  private wakeUp: () => void = noop;
  private readonly stopListening: () => void;

  constructor(private readonly agent: Agent) {
    agent.collectingResults = true;
    this.stopListening = agent.onWake((stream) => this.add(stream.result()));
  }

  /** Counts one turn of the task (the first run, a steer's, a wake turn); the first that fails fails the task. */
  add(turn: Promise<AgentResponse | undefined>): void {
    this.first ??= turn;
    turn.then(
      (res) => {
        if (res) this.turns.add(res); // a steer resolves with the response of the run it joined: counted once
      },
      (error) => {
        this.failure ??= { error };
        this.wakeUp();
      }
    );
  }

  /** A new instruction for the task: it joins the turn in flight, else it runs as a turn of its own. */
  steer(text: string): void {
    if (this.agent.isBusy) {
      this.add(this.agent.steer(text));
      return;
    }
    this.steers.push(text);
    this.wakeUp();
  }

  // True while something of the task is still to come: a new instruction, a turn, or a worker of its own.
  private unfinished(): boolean {
    return this.steers.length > 0 || this.agent.isBusy || this.agent.pendingCount > 0 || this.agent.awaitsSubagents();
  }

  /** Resolves once the worker is idle, its own workers have answered and it has read every answer: the result of the whole task. */
  async settle(signal?: AbortSignal): Promise<WorkerRunResult | undefined> {
    await this.first; // an abort stops the turn itself; a worker that started nothing is done with it
    while (this.unfinished()) {
      for (let text = this.steers.shift(); text !== undefined; text = this.steers.shift())
        this.add(this.agent.run(text));
      const woken = new Promise<void>((resolve) => (this.wakeUp = resolve));
      let idle = false;
      const quiet = this.agent.waitForIdle().then(() => void (idle = true));
      await raceAbort(Promise.race([quiet, woken]), signal, () =>
        signal ? abortErrorFor(signal, "Worker aborted") : new Error("Worker aborted")
      );
      if (this.failure) throw this.failure.error;
      if (idle && this.steers.length === 0) break;
    }
    if (this.failure) throw this.failure.error;
    let sum: WorkerRunResult | undefined;
    for (const turn of this.turns) sum = sum ? addTurn(sum, turn) : turn;
    // With several turns, and after a resume or a `ctx.stop`, the task's answer is the last one in the history.
    if (this.turns.size === 1) return sum;
    const answer = savedAnswer(this.agent.context.messages);
    return sum ? { ...sum, ...answer } : answer;
  }

  /** Ends the task. A failed or cancelled one also cancels the workers it started: nobody would read their answers. */
  close(failed: boolean): void {
    this.stopListening();
    if (failed) this.agent.cancelSubagents();
    this.agent.collectingResults = false;
  }
}
