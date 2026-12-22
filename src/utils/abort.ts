// Stopping a wait when a run is aborted.
import { noop } from "./noop.ts";

/** `work`, or a rejection with `error()` as soon as `signal` aborts, so a stopped run never waits for code that ignores the signal. What `work` does after that is dropped. */
export function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined, error: () => Error): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(error());
    if (signal.aborted) {
      work.catch(noop); // the abandoned work may still fail later: nobody listens
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
