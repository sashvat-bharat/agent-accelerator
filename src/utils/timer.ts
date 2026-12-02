/**
 * Timer limits. `setTimeout` keeps a delay of at most 2^31 - 1 ms (about 24.8 days); a longer one fires at once. Every
 * timer that enforces a limit the developer sets (request, stream, tool and scheduled-run timeouts) asks this file first,
 * so a very long limit means "no limit", never "time out now".
 */

/** The longest delay `setTimeout` keeps (2^31 - 1 ms, about 24.8 days). */
export const MAX_TIMER_MS = 2_147_483_647;

/** True when `ms` is a delay a timer can wait for: a finite number above 0 and at most {@link MAX_TIMER_MS}; anything else (unset, 0, `Infinity`, longer) means no timer; in: every timer of a configurable limit, out: whether to start one. */
export function isTimerDelay(ms: number | undefined): ms is number {
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 && ms <= MAX_TIMER_MS;
}
