import { describe, expect, test } from "bun:test";
import { ProviderError } from "../src/index.ts";
import { RETRYABLE_STATUSES } from "../src/types/errors.ts";
import { isRetryableRun, isTransientError, withRetries } from "../src/utils/retry.ts";
import { toConciseProviderError } from "../src/utils/errors.ts";

// The shape of a ProviderError, whether the SDK or user code (a custom provider) builds it: retried by its status,
// its context kept, its message on one line.

describe("retryable by status", () => {
  test("with no `retryable` given, the status decides; a `retryable` given always wins", () => {
    for (const status of RETRYABLE_STATUSES) expect(new ProviderError("x", { status }).retryable).toBe(true);
    for (const status of [400, 401, 403, 404, 501]) expect(new ProviderError("x", { status }).retryable).toBe(false);
    expect(new ProviderError("x").retryable).toBe(false);
    expect(new ProviderError("x", { status: 503, retryable: false }).retryable).toBe(false);
    expect(new ProviderError("x", { status: 400, retryable: true }).retryable).toBe(true);
  });

  test("a status given only inside `context` counts too", () => {
    const err = new ProviderError("x", { context: { status: 429 } });
    expect(err.status).toBe(429);
    expect(err.retryable).toBe(true);
  });

  test("a 503 thrown by user code is retried, and a run that failed with it may run again", async () => {
    let calls = 0;
    const result = await withRetries(
      async () => {
        calls += 1;
        if (calls === 1) throw new ProviderError("[my/model] down", { status: 503 });
        return "ok";
      },
      { baseDelayMs: 1, maxRetryDelayMs: 1 }
    );
    expect([result, calls]).toEqual(["ok", 2]);
    expect(isTransientError(new ProviderError("x", { status: 503 }))).toBe(true);
    expect(isRetryableRun(new ProviderError("x", { status: 503 }))).toBe(true);
    expect(isRetryableRun(new ProviderError("x", { status: 400 }))).toBe(false);
  });
});

describe("context", () => {
  test("fields given only inside `context` are kept; options win; options not given leave no key", () => {
    const only = new ProviderError("x", { context: { provider: "acme", model: "m1", requestId: "r1", runId: "run" } });
    expect(only.context).toEqual({ provider: "acme", model: "m1", requestId: "r1", runId: "run" });
    const both = new ProviderError("x", { provider: "openai", model: "gpt", context: { provider: "acme", model: "m1" } });
    expect(both.context).toMatchObject({ provider: "openai", model: "gpt" });
    const bare = new ProviderError("x");
    expect(Object.keys(bare.context)).toEqual([]);
  });
});

describe("one line", () => {
  test("a message with line breaks is joined with ` | `", () => {
    expect(new ProviderError("first line\r\n  second line\n\nthird").message).toBe("first line | second line | third");
  });

  test("a provider error with a multi-line body and OpenRouter's raw detail becomes one line", () => {
    const raw = Object.assign(new Error("upstream failed"), {
      status: 502,
      responseBody: "Bad gateway\nfrom the upstream route",
      raw: '{"error":"model crashed"}\nretry later',
    });
    const err = toConciseProviderError(raw, "openrouter", "acme/chat");
    expect(err.message).not.toMatch(/[\r\n]/);
    expect(err.message).toBe('[openrouter/acme/chat] request failed (502): Bad gateway | from the upstream route | {"error":"model crashed"} | retry later');
    expect((err as ProviderError).retryable).toBe(true);
  });
});
