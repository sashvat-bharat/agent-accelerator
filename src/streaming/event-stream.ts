import type { StreamEvent, AgentResponse } from "../types/response.ts";
import { noop } from "../utils/noop.ts";
import { telemetryBus } from "../telemetry.ts";
import { ValidationError, abortError } from "../types/errors.ts";

/** Listener invoked for a matching stream event type or `*`. */
export type StreamEventListener = (event: StreamEvent) => void;

/** Options for AssistantMessageEventStream. */
interface EventStreamOptions {
  /**
   * When false, `partialText`/`partialThinking` cumulative fields are stripped
   * from events before delivery. Default true (providers attach cumulative
   * partials).
   */
  includePartial?: boolean;
  /** Max buffered events when no iterator is attached. Default 1000. Oldest dropped. */
  maxBufferedEvents?: number;
  /** `false`: events go to listeners and waiting iterators only, never into the buffer (for a caller that only wants `result()`). Default true. */
  buffer?: boolean;
  /** Max approx bytes for a single delta event. Default 1MB. Oversized dropped. */
  maxEventBytes?: number;
}

type Resolver = {
  resolve: (value: IteratorResult<StreamEvent>) => void;
  reject: (err: Error) => void;
};

/** Default max buffered events. */
const MAX_BUFFERED_EVENTS = 1000;
/** Default max approx bytes per delta event. */
const MAX_EVENT_BYTES = 1_048_576;

// Approximate size of an event's new text (`delta` and `thinkingDelta`): `partialText` and `partialThinking` are the
// answer so far and grow with it, so counting them would drop every delta once an answer passed the limit; in: push's
// oversize guard, out: a character count.
function approxEventBytes(event: StreamEvent): number {
  let n = 0;
  if (typeof event.delta === "string") n += event.delta.length;
  if (typeof event.thinkingDelta === "string") n += event.thinkingDelta.length;
  return n;
}

// Reports a dropped or overflowing event on the telemetry bus; in: push/enqueueBounded, out: telemetryBus (never the console: streams are hot paths).
function reportStreamAnomaly(detail: { type: string; [k: string]: unknown }): void {
  telemetryBus.emitWarning(detail.type, `[Agent Accelerator] stream anomaly: ${detail.type}`, detail);
}

/** Async-iterable event stream returned by Agent.stream and streaming Agent.run. */
export class AssistantMessageEventStream implements AsyncIterable<StreamEvent> {
  private queue: StreamEvent[] = [];
  private resolvers: Resolver[] = [];
  private listeners: Map<string, Set<StreamEventListener>> = new Map();
  private finished = false;
  private error: Error | null = null;
  private cancelled = false;
  private cancelHandlers = new Set<() => void>();
  private finalResultPromise: Promise<AgentResponse>;
  private resolveFinalResult!: (result: AgentResponse) => void;
  private rejectFinalResult!: (err: Error) => void;
  private readonly includePartial: boolean;
  private readonly buffered: boolean;
  private readonly maxBufferedEvents: number;
  private readonly maxEventBytes: number;
  /** First listener exception captured for inspection. */
  private listenerError: Error | null = null;
  /** Count of events dropped by bounds (buffer cap / oversize / unbuffered). */
  private droppedEvents = 0;
  private hasIterator = false;
  private overflowDeferred = false;
  private producerSettles = false;
  /** What `cancel()` stops the stream with; a producer that settles the stream itself aborts its work with it. @internal */
  cancelError?: Error;

  /**
   * Creates an empty event stream. `Agent.stream()` creates and completes
   * streams automatically; this constructor is useful for custom adapters.
   *
   * @example
   * ```ts
   * const stream = new AssistantMessageEventStream();
   * stream.on("text_delta", (event) => process.stdout.write(event.delta ?? ""));
   * ```
   */
  constructor(opts?: EventStreamOptions) {
    this.includePartial = opts?.includePartial !== false;
    this.buffered = opts?.buffer !== false;
    this.maxBufferedEvents =
      typeof opts?.maxBufferedEvents === "number" &&
      Number.isFinite(opts.maxBufferedEvents) &&
      opts.maxBufferedEvents > 0
        ? Math.floor(opts.maxBufferedEvents)
        : MAX_BUFFERED_EVENTS;
    this.maxEventBytes =
      typeof opts?.maxEventBytes === "number" && Number.isFinite(opts.maxEventBytes) && opts.maxEventBytes > 0
        ? Math.floor(opts.maxEventBytes)
        : MAX_EVENT_BYTES;
    this.finalResultPromise = new Promise<AgentResponse>((resolve, reject) => {
      this.resolveFinalResult = resolve;
      this.rejectFinalResult = reject;
    });
    // Prevent unhandled rejection when no one awaits result()
    this.finalResultPromise.catch(noop);
  }

  /** First listener exception, if any listener threw (stored, never logged). */
  getListenerError(): Error | null {
    return this.listenerError;
  }

  /** Number of events dropped by bounds. */
  getDroppedCount(): number {
    return this.droppedEvents;
  }

  /** Publishes an event to listeners and async iterators. */
  push(event: StreamEvent): void {
    // A cancelled stream carries nothing more but its failure.
    if (this.finished || (this.cancelled && event.type !== "error")) return;

    // 1MB oversize guard — drop a delta whose new text is oversized (no console); the answer so far is not counted.
    if (approxEventBytes(event) > this.maxEventBytes) {
      this.droppedEvents++;
      reportStreamAnomaly({ type: "stream_event_oversize", eventType: event.type });
      return;
    }

    let out: StreamEvent = event;
    if (!this.includePartial && (event.partialText !== undefined || event.partialThinking !== undefined)) {
      out = { ...event };
      delete (out as { partialText?: unknown }).partialText;
      delete (out as { partialThinking?: unknown }).partialThinking;
    }

    if (out.type === "error") {
      this.error =
        (out.error instanceof Error ? out.error : new Error(String(out.error))) ?? new Error("Unknown error in stream");
      // Single error semantic: deliver the error event to listeners,
      // reject result(), mark finished, reject pending iterators, and queue
      // the error event so a late iterator observes it before failing.
      this.deliverToListeners(out);
      try {
        this.rejectFinalResult(this.error);
      } catch {
        // why: rejecting an already-settled promise helper must not throw.
      }
      this.finished = true;
      const first = this.resolvers.shift();
      if (first) {
        first.resolve({ value: out, done: false });
        for (let r = this.resolvers.shift(); r; r = this.resolvers.shift()) {
          r.reject(this.error);
        }
      } else if (this.buffered) {
        this.enqueueBounded(out);
      }
      return;
    }

    // Trigger registered event listener callbacks
    this.deliverToListeners(out);

    const resolver = this.resolvers.shift();
    if (resolver) {
      resolver.resolve({ value: out, done: false });
    } else {
      // No waiter right now (typical between `next()` polls of a burst):
      // buffer for the iterator with a hard cap. Overflow drops the
      // oldest with an anomaly report — see `enqueueBounded`. A stream built
      // with `buffer: false` has no iterator to feed and keeps nothing.
      if (this.buffered) this.enqueueBounded(out);
    }
  }

  // Calls the listeners of the event's type and `*`, remembering the first listener error instead of throwing; in: push, out: those callbacks.
  private deliverToListeners(event: StreamEvent): void {
    const specificListeners = this.listeners.get(event.type);
    if (specificListeners) {
      for (const listener of specificListeners) {
        try {
          listener(event);
        } catch (e) {
          // why: one bad listener must not break the stream or other
          // listeners; capture the first exception for inspection instead.
          if (!this.listenerError) {
            this.listenerError = e instanceof Error ? e : new Error(String(e));
          }
        }
      }
    }
    const allListeners = this.listeners.get("*");
    if (allListeners) {
      for (const listener of allListeners) {
        try {
          listener(event);
        } catch (e) {
          // why: same as above — isolate wildcard-listener failures.
          if (!this.listenerError) {
            this.listenerError = e instanceof Error ? e : new Error(String(e));
          }
        }
      }
    }
  }

  // Buffers an event for the iterator, dropping the oldest non-error events beyond the cap; in: push, out: this.queue.
  private enqueueBounded(event: StreamEvent): void {
    this.queue.push(event);
    while (this.queue.length > this.maxBufferedEvents) {
      // Drop oldest buffered event to bound memory. Error events are
      // never dropped: if the oldest is an error, drop the next-oldest
      // non-error instead; if the queue is all errors, keep them.
      if (this.queue[0]?.type === "error") {
        const idx = this.queue.findIndex((e) => e.type !== "error");
        if (idx === -1) break;
        this.queue.splice(idx, 1);
      } else {
        this.queue.shift();
      }
      this.droppedEvents++;
      if (this.listeners.size === 0 || this.hasIterator) {
        reportStreamAnomaly({ type: "stream_buffer_overflow" });
      } else {
        this.overflowDeferred = true;
      }
    }
  }

  /** Completes the stream and resolves result() with the final response. */
  end(finalResponse?: AgentResponse): void {
    if (this.finished) return;
    if (this.cancelled) {
      this.fail(this.cancelError ?? abortError("Stream aborted")); // a cancelled run never ends as a normal one
      return;
    }
    if (!finalResponse) {
      // Never hang result() — ending without a response is a
      // programming error, so fail loudly instead of leaving consumers
      // waiting forever.
      this.fail(new ValidationError("end() requires response"));
      return;
    }
    this.finished = true;

    this.resolveFinalResult(finalResponse);

    // Flush any waiting resolvers as done
    for (let resolver = this.resolvers.shift(); resolver; resolver = this.resolvers.shift()) {
      resolver.resolve({ value: undefined, done: true });
    }
  }

  /** Fails the stream and rejects pending consumers. */
  fail(error: Error): void {
    if (this.finished) return;
    // Delegate to push for unified error handling (listeners + queue + rejection)
    this.push({ type: "error", error } as StreamEvent);
  }

  /** True once cancel() has been called. Background work should stop. */
  isCancelled(): boolean {
    return this.cancelled;
  }

  /** Registers a callback invoked once on cancel(). Returns an unsubscribe fn. */
  onCancel(handler: () => void): () => void {
    if (this.cancelled) {
      try {
        handler();
      } catch {
        // why: a throwing cancel handler must not break the canceller.
      }
      return noop;
    }
    this.cancelHandlers.add(handler);
    return () => {
      this.cancelHandlers.delete(handler);
    };
  }

  /**
   * The producer of this stream ends it itself after `cancel()`, once its work has stopped, so nothing of it is still
   * running when `result()` rejects and the failure can say what was done. @internal
   */
  awaitProducer(): void {
    this.producerSettles = true;
  }

  /** Cancels the stream: stops background work and rejects result() with AbortError. A run's stream rejects once the run
   * has stopped, with `err.partial`. Safe to call multiple times. Breaking out of for-await calls this automatically. */
  cancel(reason?: unknown): void {
    if (this.finished || this.cancelled) return;
    this.cancelled = true;
    const err = reason instanceof Error ? reason : null;
    this.cancelError = err && err.name === "AbortError" ? err : abortError("Stream aborted");
    for (const h of [...this.cancelHandlers]) {
      try {
        h();
      } catch {
        // why: isolate faulty cancel handlers so every handler still runs.
      }
    }
    this.cancelHandlers.clear();
    if (!this.producerSettles) this.fail(this.cancelError);
  }

  /** Registers a listener for an event type or `*`. */
  on(event: string, listener: StreamEventListener): this {
    let listeners = this.listeners.get(event);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(event, listeners);
    }
    listeners.add(listener);
    return this;
  }

  /** Removes a previously registered listener. */
  off(event: string, listener: StreamEventListener): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  /** Resolves when the stream finishes with the normalized AgentResponse. */
  result(): Promise<AgentResponse> {
    return this.finalResultPromise;
  }

  // Iterator over the stream: buffered events first, then waits for new ones; breaking out cancels the stream and a failed stream rejects after delivering its error event; in: for-await consumers, out: StreamEvents.
  [Symbol.asyncIterator](): AsyncIterator<StreamEvent> {
    this.hasIterator = true;
    if (this.overflowDeferred) {
      this.overflowDeferred = false;
      reportStreamAnomaly({ type: "stream_buffer_overflow" });
    }
    let iteratorDone = false;
    return {
      return: (): Promise<IteratorResult<StreamEvent>> => {
        if (!iteratorDone) {
          iteratorDone = true;
          this.cancel();
        }
        return Promise.resolve({ value: undefined, done: true });
      },
      throw: (err?: unknown): Promise<IteratorResult<StreamEvent>> => {
        if (!iteratorDone) {
          iteratorDone = true;
          this.cancel(err);
        }
        return Promise.reject(err);
      },
      next: (): Promise<IteratorResult<StreamEvent>> => {
        // A queued error event is delivered first; the NEXT next() call rejects, so consumers see the event before the failure.
        const value = this.queue.shift();
        if (value !== undefined) return Promise.resolve({ value, done: false });

        if (this.finished) {
          if (this.error) {
            return Promise.reject(this.error);
          }
          return Promise.resolve({ value: undefined, done: true });
        }

        return new Promise<IteratorResult<StreamEvent>>((resolve, reject) => {
          this.resolvers.push({ resolve, reject });
        });
      },
    };
  }
}
