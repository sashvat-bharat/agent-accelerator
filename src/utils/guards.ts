/** Small type guards shared across the SDK. Each one checks exactly what its type says. */

/** True for a plain object (not null and not an array): the shape of a parsed JSON object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Recursively freezes an object graph in place; in: config lists and built-in model tables, out: the same value, read-only. */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}
