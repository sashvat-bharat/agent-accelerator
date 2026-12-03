# src/tools/

Defining tools and running them.

| File                 | What it is                                                                                                                                                                                                                                                                                                                                       |
| :------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool.ts`            | `tool()` factory, name validation, `toStandardToolDeclarations`.                                                                                                                                                                                                                                                                                 |
| `schema.ts`          | Zod to JSON Schema (Zod 4 through Zod's converter, output side then input side, then the input side with coerced dates and bigints as strings (date-time for a date); a type JSON cannot carry, or a non-Zod-4 schema without a readable object shape, is a ValidationError naming where it is used), `$ref` resolution, `stripSchemaForGoogle`. |
| `executor.ts`        | `executeToolCalls`: validation, concurrency (8 global + per-tool), attempts, timeout, result cap, error scrubbing, `ctx.stop`, `tool.*` events, per-call logs.                                                                                                                                                                                   |
| `tool-content.ts`    | `toolContent([...])`: a branded (private Symbol) tool result of text and media. The executor turns it into `result` (text) plus `parts` (inline data URLs), so only a tool's own code can produce media.                                                                                                                                         |
| `subagent-result.ts` | The private-Symbol brand that marks a result as made by the SDK's delegation tools.                                                                                                                                                                                                                                                              |

## Invariants

- Tool names match `^[a-zA-Z0-9_-]{1,64}$`, must not be `__proto__`, and must not collide after normalization (checked in the `Agent` constructor). The name a model asks for is looked up among the agent's OWN tools only (`Object.hasOwn`), so `constructor` or `toString` is an unknown tool, never an inherited member of `Object`.
- One attempt by default; only idempotent tools retry transient failures (what counts as transient is the one `isTransientError` in `utils/errors.ts`, shared with the provider retries); the timeout is best effort (`ctx.signal` is cooperative), and an uncooperative tool no longer holds an aborted run.
- Results are capped by serialized size (default 20000 chars); nested error stacks and absolute paths are scrubbed. The telemetry bus gets full detail, the model gets the scrubbed text.
- After a crash, `finishInterruptedTools` (`agent/loop.ts`) runs a call that has no saved result again only when `isReplaySafe` (`replay: "safe"` or `idempotent: true`); every other call gets the `toolInterrupted` result and a `tool.call_interrupted` event. The `subagents` tool is `replay: "safe"` (the worker registry makes the replay exactly-once).
- A truncated call (`{ __truncated_raw }`) never executes.
- `ctx.stop(reason)` throws a private signal; the batch finishes, then the loop ends the run as `stopped`.
- Only branded envelopes get their `_subagentMetadata` trusted; the executor passes them through untouched.
- Failures return `Error executing <name>: <msg>` plus a JSON block (attempts, timedOut, last progress, hint).
