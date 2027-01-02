# Migration

> What was removed or renamed, and what to use now.

## Upgrading to 1.9.4

1.9.4 adds durable in-session KV-cache-preserving auto-compaction and raises the default `limits.requestTimeoutMs` from 5 minutes (`300_000`) to 10 minutes (`600_000`). No public name is removed or renamed.

- Added the built-in `compaction` prompt (`DEFAULT_PROMPTS.compaction`, `src/prompts/compaction.md`).
- Persisted optional `summary: { upTo, text, at }` compaction breakpoints in `session.json` (`version: 1` unchanged) and journal `meta` records; full message history remains intact on disk.
- Between turns in both `run()` and `stream()`, when `lastInputTokens` hits the resolved compaction threshold, the SDK appends the compaction instruction to a shallow copy of the request messages (reusing the hot KV cache with zero stripping and leaving no orphaned prompt in `context.messages`), saves `summary`, drops live provider chain state (including Google `previous_interaction_id`), and sends `[summary, ...messages.slice(upTo)]` on subsequent turns.
- Added a compact-once-and-retry fallback when a provider returns a context-too-long error in `run()`.
- Emits the `context.compacted` telemetry event when a compaction breakpoint is saved.
- Increased the default `limits.requestTimeoutMs` from `300_000` (5 min) to `600_000` (10 min).

## Upgrading to 1.9.3

1.9.3 adds compaction configuration, strict context-window validation, and threshold parsing in preparation for automatic in-session KV-cache compaction (`1.9.4`). No public name is removed or renamed.

- `setModels()` now accepts optional `default.compaction_model` and object entries in `providers.<p>.models` (`{ id, compaction_at_percent?, compaction_at?, context_window? }`).
- `setConfigs()` / `configs.json` now support per-model `compaction_at_percent` (`10`–`95`, default `90`) and `compaction_at` (positive integers or `"128K"`/`"1M"` shorthand strings).
- `AgentConfig` now accepts `compactionAtPercent`, `compactionAt`, and `contextWindow` (setting both `compactionAt` and `compactionAtPercent` throws `ConfigError`).
- Added `agent.resolveCompactionThreshold(catalogContextWindow?)` with precedence: Agent option → settings → `setModels()` entry → `90%` default.

## Upgrading to 1.9.2

1.9.2 moves sub-agent traces out of `session.json` and `journal.ndjson` into per-subagent JSON files under `<session>/subagents/<name>-<trackingId>.json`, and releases cached step arrays from closed dynamic workers in memory.

- In directory persistence mode (`persist: { dir }` / `persist: {}`), `session.json` and `journal.ndjson` `meta` lines no longer embed the `subagents` map; each trace is saved durably under `<session>/subagents/<name>-<trackingId>.json`.
- `loadSessionDir()` loads those files back into `session.subagents` automatically (per-file entries win over legacy inline entries), so existing sessions and `agent.track()` keep working transparently.
- Single-file persistence (`persist: { file }`) keeps `subagents` inline for portability.
- Closing a dynamic worker (`agent.workers.close(id)`) drops `metadata.steps` from its cached `lastReply` while keeping the full trace on disk.

## Upgrading to 1.9.1

1.9.1 consolidates all agent and session spending caps into the single live `sessionBudget` option, removes per-run/per-worker/scheduled budget knobs, cancels running session workers immediately when the cap is reached, and warns once per model when pricing is missing.

Breaking changes:

- Renamed `AgentConfig.usageLimit` to `AgentConfig.sessionBudget` (the `BudgetExceededError` message now starts with `Session budget reached`, and `context.limit` is `"sessionBudget"`).
- Removed `AgentConfig.budget`, `Agent.budget`, `Agent.budgetParent`, and `Agent.budgetState` (along with `reserveSpawn()`, `chargeBudgetUsage()`, and `ensureBudgetState()` in `src/agent/delegation.ts`). The `Budget` type remains exported for stateless media generators.
- Removed `dynamicSubagents.workerBudget` and `dynamicSubagents.scheduledActionBudget`.
- Added `agent.sessionBudget` and `agent.setSessionBudget(limit)` so raising the budget unblocks a stopped session immediately for the agent and all workers sharing it.
- Exceeding `sessionBudget` cancels running background workers in that session immediately.
- Added the `model.pricing_missing` warning event (emitted once per model per agent when a turn has no provider-reported cost and no catalog price).

## Upgrading to 1.9.0

1.9.0 makes sub-agents always start with a clean blank context (system prompt + task only) and fixes crash recovery for nested dynamic workers.

Breaking changes:

- Removed `WorkerSpec.history`, `agent.workers.turns()`, and the `history` argument from the `subagents` tool (`spawn`). The `list` command no longer returns a numbered list of finished parent turns. Always pass everything a worker needs in its `instructions` and `task`.

Bug fixes:

- When a persistent dynamic worker recovers after a crash before persisting its first run mark, it now calls `recoverBackgroundWork()` so any active or undelivered child sub-agents saved under its folder are still re-attached.

## Upgrading to 1.8.6

Identical to `1.8.5` with no code changes: republished as `1.8.6` because `1.8.5` was accidentally published and unpublished on npm (npm permanently retires unpublished version numbers).

## Upgrading to 1.8.5

1.8.5 finishes the 7-day SDK review: strict `--ttl` parsing in `update-models`, exporting `AgentHooks` and `HookContext`, consistent tool result names, safe `normalizeFinishReason` lookup, surrogate-safe result truncation, OpenRouter model list caching/validation, canonical custom model provider keys, deep-frozen built-in model tables, catalog shard fields, safe settings parsing with BOM stripping, flexible data URLs and long slash-path checks, pre-network video edit budget estimation, multimodal embedding warnings and chunk dimension checks, generator `timeoutMs` validation, documentation updates, removing `.npmignore`, running offline examples in tests, and allowing `repeatEvery: null` in `agent.scheduled.update`. No public name is removed or renamed.

A few changes show in a running program. Check these before you upgrade:

- **New exports:** `AgentHooks` and `HookContext` are now exported from `agent-accelerator`.
- `update-models --ttl=...` now accepts only positive numbers with an optional `ms`, `s`, `m`, `h`, or `d` suffix and throws `ConfigError` on anything else.
- Built-in image, embedding, video, and decision model tables are now deep-frozen; mutating returned entries throws in strict mode.
- `generateImage()`, `generateEmbedding()`, and `generateDecision()` now reject negative or `NaN` `timeoutMs` values with `ValidationError`, matching `generateVideo()`.
- `generateEmbedding()` now throws a non-retryable `ProviderError` (with partial vectors and usage) when chunked requests return inconsistent vector lengths.
- `generateVideo()` and `video.edit()` now estimate cost from the source clip's `durationSeconds` or the model's maximum duration when `durationSeconds` is unset, stopping over-budget requests pre-network.
- `agent.scheduled.update` now accepts `repeatEvery: null` to convert a repeating action into a one-shot without deleting and recreating it.

All the changes:

- Validated `--ttl` strictly in `src/update-models.ts` (positive number with optional `ms`/`s`/`m`/`h`/`d` suffix, else `ConfigError`).
- Exported `AgentHooks` and `HookContext` from `src/index.ts` (`MAX_NAMES`: 250 -> 252).
- Used `resolved.name` on Zod schema errors, JSON Schema errors, and thrown execution errors in `src/tools/executor.ts`.
- Used `Object.hasOwn()` in `normalizeFinishReason()` so `"constructor"`, `"toString"`, and `"__proto__"` map safely to `"error"` with `rawFinishReason`.
- Stepped back one UTF-16 code unit in `truncateResultString()` when cutting at a high surrogate so truncated emoji strings stay valid.
- Hardened `createOpenRouterList()` to prefer a newer in-memory fallback over a stale disk copy when disk writes fail, treat it as fresh within its TTL, key failure backoff by cache path and URL, filter malformed entries missing required strings or arrays on load, and validate `ttlMs` as positive and finite.
- Used `canonicalProvider()` in `customRegistryKey()` and `getModelsForProvider()` so models registered under aliases like `"gemini"` or `"Gemini"` resolve and list under `"google"`.
- Kept `length` non-configurable in `lazyModelList()` Proxies so `Object.keys()`, spread, and `Object.assign()` work without throwing, and shared `deepFreeze()` from `src/utils/guards.ts` to deep-freeze the built-in image, embedding, video, and decision tables.
- Kept `description`, `api`, and `provider.api` in catalog shards so `mapModelSpec()` populates them when present.
- Switched `shape()` in `src/config/settings.ts` to `Object.hasOwn()` to reject prototype keys, and stripped a leading UTF-8 BOM (`U+FEFF`) before parsing `configs.json`.
- Parsed `data:` URLs up to the first comma in `normalizeMediaInput()` (supporting extra parameters, empty MIME types, line-wrapped base64, and non-base64 payloads), and checked disk existence before treating long `/` or `./` strings as raw base64.
- Estimated video edit and auto-duration costs from `continueFrom.durationSeconds` or the model's maximum duration before calling the provider.
- Emitted a `provider_warning` when Google drops `task` or `title` on a multimodal `gemini-embedding-2` item, and clarified `docs/guides/embeddings.md`.
- Checked that all chunked embedding vectors share the same length before returning `EmbeddingResult`.
- Extracted `resolveTimeoutOption()` in `src/utils/timer.ts` and validated `timeoutMs` across image, embedding, decision, and video generators.
- Added Anthropic to the provider comparison table in `docs/guides/models-and-providers.md`, changed the 3 Dec 2026 video reroute note to past tense in `docs/guides/videos.md`, listed example `16` as offline in `README.md` and `docs/README.md`, and listed operational defaults in `docs/how-it-works.md`.
- Removed the unused `.npmignore` file (`package.json` uses a `files` allowlist).
- Added `test/offline-examples.test.ts` to run offline examples `16`–`20` in isolated temp directories, and passed the offline `apiKey`/`fetch` on the OpenRouter edit call in `examples/17-image-generation.ts`.
- Accepted `repeatEvery: null` in `ScheduledActionPatch`, `updateScheduledAction()`, and the `scheduled_actions` tool to remove repetition from an existing scheduled action.

## Upgrading to 1.8.3

1.8.3 fixes worker trace status/lookup and error flags, steering scoping and persistence, governor wake rescheduling, Google/OpenAI/OpenAI-compatible/OpenRouter parity and safety fixes, stream error delivery and buffering, session journal metadata building, scheduler delivery ordering, zero-price catalog handling, `ToolError.expose`, and `fauxProvider` finish reasons. No public name is removed or renamed.

A few changes show in a running program. Check these before you upgrade:

- Failed `subagents` launch results and failed standalone `agentToTool` calls now return `isError: true`, and `mergeSubagentTraces()` keeps `"error"` status instead of overwriting it with `"done"`.
- Fixed sub-agent tools (`agentToTool`) now only steer running workers belonging to their own fixed sub-agent name via `WorkerRegistry.steerFixed()`.
- Google history rebuilds now skip foreign-provider thinking parts and preserve stored assistant part order (matching OpenAI history rebuilds).
- OpenAI-compatible responses now store the same `clampToolCallId()` id that history replays, enforce the 1 MB `ERROR_BODY_LIMIT` on non-2xx `generate()` replies, and keep `"content_filter"` when refusal text accompanies `finish_reason: "content_filter"`.
- Pending stream iterators now receive the `"error"` event before rejecting on the following `next()` call, and `buffer: false` streams do not queue error events.
- `ToolError` instances thrown with `expose: false` now report `"Tool execution failed"` to the model (when no `redactError` hook is set) while still sending the full error to telemetry.

All the changes:

- Preserved `"error"` status in `mergeSubagentTraces()`, normalized `NAME-<hex>` display ids with `rawTrackingId()` in `trackSubAgent()`, and returned `isError: true` from failed `subagents` launches and standalone `agentToTool` calls.
- Added `WorkerRegistry.steerFixed()` so `agentToTool` refuses to steer workers from other tools, and called `entry.active.run.steer()` before `appendSteer()` so rejected steers are never persisted.
- Added `Governor.scheduleWake()` to re-arm rate-limit pause wake callbacks when a timer fires before `pausedUntil`.
- Converted plain-string `role: "tool"` messages to `function_result` steps in Google `latestTurnInput()` and `fullHistorySteps()`, preserved stored assistant part order in Google and OpenAI history rebuilds, and skipped foreign-provider thinking on Google.
- Applied `toolTurnFinishReason()` in non-streaming Google `parseInteraction()` and OpenAI/compat `parseResponse()` so `generate()` matches `stream()`.
- Inserted a newline `thinking_delta` between distinct streamed Google thought steps, and emitted `thinking_delta` for reasoning arriving only in OpenAI `response.completed`.
- Cancelled Google stream bodies on early exit, enforced the 64 MB per-event cap (`CHAT_REPLY_LIMIT`), preserved `TimeoutError` through `failStream()`, and retried once with full history on a chained stream open `404` before any `start` event.
- Checked `finish_reason: "error"` inside OpenRouter `plainReplyAsStream()` so plain JSON error replies retry, and kept `"content_filter"` in compat `parseResponse()` and `stream()`.
- Stored `clampToolCallId()` ids consistently in OpenAI-compatible whole and streamed replies.
- Built OpenAI-compatible `raw.request.headers` from `requestInit()` so omitted session headers are not listed in audit records.
- Used `ERROR_BODY_LIMIT` (1 MB) instead of `CHAT_REPLY_LIMIT` (64 MB) for non-2xx replies in `OpenAICompatibleChatProvider.doFetch()`.
- Delivered `"error"` events to the first pending stream iterator before rejecting on the next call, skipped queueing errors when `buffer: false`, split oversize (>1 MB) plain replies into 512 KB surrogate-safe delta chunks in `endWithPlainReply()` and OpenRouter `plainReplyAsStream()`, and suppressed unused-buffer `stream_buffer_overflow` warnings for callback-only streams.
- Excluded tool-call ids already answered by structured `tool_result` parts from `callIdsByName()`, and emitted tool-to-user bridge turns in compat and OpenRouter only when a non-empty user message is actually sent.
- Updated `streamedCallIndex()` to start a new call when a repeated `index` carries a different non-empty id.
- Extracted `buildSessionMeta()` in `src/session/store.ts` so `SessionJournal.metaOf()` no longer clones `runMarks`, `usageTotals`, `fixedUsage`, or messages on every sync.
- Wrote scheduler `lastRun` before removing `delivery.json` in `Scheduler.deliver()`, and documented that `scheduled_action.delivered` is emitted at most once.
- Added `hasCatalogPrice()` in `priceUsage()` so models registered with explicit `0/0` pricing report a catalog cost of `$0` instead of `undefined`.
- Honoured `ToolError.expose: false` in the tool executor by returning `"Tool execution failed"` to the model when no `redactError` hook is configured.
- Checked `reply.finishReason` before defaulting to `"tool_calls"` in both JSON and SSE builders of `fauxProvider`.

## Upgrading to 1.8.2

1.8.2 hardens folder locks and mutexes, catalog lookup and refresh safety, private-host and URL secret guards, media generator timeouts/headers/billing/errors, `1.5.0` versioning docs, and agent loop/restart safety. No public name is removed or renamed.

A few changes show in a running program. Check these before you upgrade:

- Folder `.lock` files now carry a unique `token` field; a displaced owner no longer refreshes or removes another owner's lock, and stale-lock takeover is serialized through an exclusive `.takeover` guard in both `lockFolder()` and `withFileMutex()`.
- Non-`ENOENT` read errors on `.lock` or mutex files now throw `ConfigError` immediately instead of spinning.
- Catalog downloads missing any supported provider (`google`, `openai`, `anthropic`, `openrouter`) are rejected, and a corrupt listed shard now emits `catalog_shard_corrupt` and marks the catalog expired.
- `isBrowserRuntime()` returns `false` under Node or Bun even when DOM shims (`window.document`) are present, keeping SSRF protections active on servers.
- Special IP ranges (`192.0.0.0/24`, `198.18.0.0/15`, multicast, reserved/broadcast, local-use NAT64, and private embedded 6to4) are now blocked by `isPrivateAddress()`.
- OpenRouter video downloads from origins other than the configured base URL now send only `User-Agent`, and absolute OpenRouter API file links are rewritten through a configured proxy `baseUrl`.
- Non-wake running background task records are now marked `"failed"` on startup instead of staying `"running"` permanently.

All the changes:

- Tokenized folder locks (`{ holds, token }`) with `ownsFolderLock()` and atomic stale-lock takeover via `.takeover` in `lockFolder()` and `withFileMutex()`.
- `lockFolder()` and `withFileMutex()` retry only on `ENOENT` and throw `ConfigError` on other read errors.
- Added `{ sweepFile }` to `lockFolder()`; `persist.file` sweeps only temp leftovers of that file in its own folder.
- Removed `-zen`/`-go` suffix stripping from catalog provider lookups, restricted fuzzy matches to the requested vendor prefix, and prevented global index fallback from stripping vendor prefixes.
- Emitted `catalog_refresh_failed` on refresh failure, rejected payloads missing any supported provider, and emitted `catalog_shard_corrupt` (marking the catalog expired) on unreadable shards.
- Ignored server-side DOM shims in `isBrowserRuntime()` on Node/Bun, and blocked multicast, reserved/broadcast, `192.0.0.0/24`, `198.18.0.0/15`, local NAT64, and private embedded 6to4 addresses in `isPrivateAddress()`.
- Passed URLs through `redactUrlSecrets()` in media `ValidationError` and `RemoteFetchError`, matched up to the last `@` in URL credentials, and clarified `docs/guides/tools.md` error scrubbing.
- Kept video HTTP timeouts and abort signals active through body consumption in `openrouter-video.ts` and `google-video.ts`, enforced remaining time of one overall deadline across follow-up requests, removed Google's hidden 600 s file-wait cap when no deadline is set, stopped polling immediately when `sleep()` reaches the deadline, and documented OpenRouter's 24-hour polling cap.
- `imageTool` now reports `error.partial.usage` when `generateImage()` throws after billing.
- Priced replies before validation across image, decision, embedding, and video generators so `error.partial.usage` reflects billed calls, kept valid decision answers on partial failure, and attached `jobId`/`responseId` when a finished video reply is empty.
- Stripped all custom headers except `User-Agent` on cross-origin OpenRouter video downloads, and rewrote absolute OpenRouter API file links through a configured proxy `baseUrl` for both `generateVideo()` and `resumeVideo()`.
- Passed per-call `baseUrl` to `ensureOpenRouterDecisionModels()` so proxy keys never hit OpenRouter's default host.
- Documented plainly in `docs/versioning.md` and `docs/migration.md` that `1.5.0` changed `agent.workers.spawn()` / `message()` from `Promise<WorkerReply>` to `Promise<WorkerLaunch>` and made sub-agent tools non-blocking.
- Recorded sanitized tool results in `allToolResults` and history before enforcing worker budgets in both `runAgentLoop` and `streamAgentLoop`.
- Enforced `fileAccess.roots` on `history` and `messages` returned by `beforeRequest` before replacing saved history or sending.
- Aligned outdated comments and architecture notes across `agent/`, `providers/`, `session/`, `scheduler/`, `models/`, `config/`, and `types/`, and updated `lookupCache` notes from LRU to FIFO.
- Rejected invalid steer entries in `drainSteerInbox()` via `entry.settle.reject` / `entry.stream` error instead of silently resolving them as success.
- Marked non-wake running background task records as `"failed"` on restart in `dropNamedSessionTasks()`.

## Upgrading to 1.8.1

1.8.1 adds per-call background choice for tools (`background: "auto"`) and fixes the next batch of issues from the full review across OpenAI-compatible and OpenRouter replies, session persistence, scheduler locking, audio pricing, tool execution, and settings files. No public name is removed or renamed.

A few changes show in a running program. Check these before you upgrade:

- **New option:** `tool({ background: "auto" })` adds an optional boolean `run_in_background` parameter to the tool schema (omitted on runs that cannot deliver later) and strips it before validation, `beforeTool`, and `execute`. Omitting it or passing `false` runs normally; passing `true` runs in the background. A tool with `background: "auto"` cannot define its own `run_in_background` parameter.
- A timed-out tool whose previous attempt is still running is no longer retried while that attempt is live, and a waiter for a `maxConcurrency` slot times out after `timeoutMs`.
- An idempotent tool now retries its own network `ETIMEDOUT` errors (`toolTimeout` controls the default no-retry rule for `timeoutMs`).
- `maxResultChars` now caps thrown/redacted error messages, `ctx.stop()` reasons, `beforeTool` block reasons, and `afterTool` replacements, and schema error details cap at 2,000 characters.
- Plain JSON Schema tool inputs are now validated before `execute()`.
- Stalled scheduled runs whose `cookStartedAt` was replaced by another run are dropped instead of delivered alongside the new run, and live same-host scheduler owners are no longer recovered merely because their heartbeat paused past 60 s.
- `loadSessionDir()` now throws `SessionLoadError` for non-`ENOENT` read errors instead of returning `null`.
- Saving `configs.json` with an unsupported format `version` throws a `ConfigError` instead of overwriting it.

All the changes:

- OpenAI-compatible Chat Completions whole and streamed replies now read `text` and `thinking` parts from array `content` (as Mistral reasoning models send), without duplicating `reasoning_details` or `reasoning_content`.
- OpenRouter streamed `reasoning_details` chunks now merge only when consecutive with matching slot and type, and encrypted blocks with different `id`s never merge.
- OpenAI-compatible adapters now save `reasoning_content` as `providerSteps` and resend it on tool-call turns after the last user message for the same provider (DeepSeek thinking mode).
- `SessionJournal.snapshot()` now writes non-empty `pending` and `tools` directly into `session.json` so a crash before rewriting `journal.ndjson` never drops them.
- `SessionTelemetry.formatBar()` now computes context share from the current turn's `inputTokens + outputTokens` instead of summing all turns and cache reads.
- Scheduler `liveOwner()` now compares hostname alongside `pid` (preventing containers running as pid 1 from recovering each other's live runs).
- Scheduler `liveOwner()` keeps live same-host owners alive past 60 s of heartbeat pause, `finish()` drops stalled results overtaken by a new run, `recoverCooking()` re-checks `cookStartedAt` and `lastRun.file` under the mutex, and `markMissed()` guards `cookStartedAt`.
- Scheduler `byCreation()` coerces `createdAt` and `id` with `String(... ?? "")` so one hand-edited numeric `createdAt` cannot stop all actions.
- Session loading skips non-object `runs` and stops cleanly on non-object journal lines, throws `SessionLoadError` on non-`ENOENT` read errors, and quarantines damaged journals to `*.corrupt-<ts>` before overwriting.
- Google `mapUsage()` reads `input_tokens_by_modality` into `usage.inputDetails`, and `priceUsage()` bills `inputDetails.audioTokens` as a subset of fresh input at the audio input rate inside `inputCost`.
- `src/index.ts` now exports the public all-optional `AgentRunLimits` interface from `src/types/agent.ts`.
- Tool retries never overlap a still-running timed-out attempt, and `err.toolTimeout` replaces `err.code === "ETIMEDOUT"` for the default no-retry-on-timeout rule.
- `maxResultChars` applies across thrown/redacted errors, `ctx.stop()`, `beforeTool` blocks, and `afterTool` replacements; schema validation details cap at 2,000 chars.
- `scrubErrors()` sanitizes every string inside error-shaped values (not only `message`); `toJsonSafe()` honors `toJSON()`, formats `URL` and `RegExp`, and converts invalid `Date` to `null`.
- `zodToJsonSchema()` and `stripSchemaForGoogle()` resolve local `$ref` definitions on plain JSON Schemas before `$defs`/`definitions` are stripped.
- `validateJsonSchema()` validates plain JSON Schema tool inputs (including hook-rewritten arguments) before `execute()`.
- `maxConcurrency` semaphores are keyed by `(identity, limit)`, acquired before the global batch slot, and bounded by `timeoutMs`.
- Zod tool input validation now uses `await safeParseAsync()` when available, supporting async `refine()` and `transform()`.
- Unsupported-version `configs.json` files are left untouched and never overwritten; `configs.json.bak` refreshes on save so corrupt hand edits restore the latest saved version; catalog `meta.json` loads lazily on first use instead of at module import.
- New: `tool({ background: "auto" })` lets the model choose per call via an optional boolean `run_in_background` parameter.

## Upgrading to 1.8.0

1.8.0 adds background tools and fixes more bugs, most of them about what reaches the model: server-side chains, reasoning, inputs a model cannot read and half answers. No name is removed or renamed.

A few changes show in a running program. Check these before you upgrade:

- Claude and OpenAI are sent the reasoning of earlier turns, so input token counts are higher and a `maxTotalTokens` limit or a `budget` may stop work sooner.
- On OpenRouter and compatible endpoints, a stream cut half way now fails instead of returning the half answer.
- A prompt the SDK refuses is taken out of the history, and `stream()` reports a failure after the rollback.
- Media of earlier turns that a model cannot read is sent as a note, where the call used to fail.
- With Claude, a schema with a map is asked for in the prompt, or its tool is sent without `strict`.

All the changes:

- New: `tool({ background: true })`. The call answers "started" at once and the result arrives later, as a sub-agent's does. `onWake`'s `info.kind` gains `"tool"`, and three prompts are added: `backgroundStarted`, `backgroundFinished`, `backgroundFailed`. Saved sessions keep these calls in `background/` as tasks of kind `"tool"`, so they survive a restart. `agent.backgroundTools` lists and cancels the running ones (type `BackgroundToolCall`). See [Background tools](guides/tools.md#background-tools).
- A background task whose record cannot be written (disk full, a damaged or deleted file) still delivers its answer, and reports `session.background_write_failed`. Before, the answer was lost, `wait()` threw and the process could exit on an unhandled rejection.
- After a crash, a sub-agent's task that had not started now starts afresh. Before, it could be answered with the sub-agent's previous answer. Saved task records gain a `priorRunId` field.
- With `stateless: true` and sub-agents, the turn that reports an answer now sees the conversation of the run that started the sub-agent. Before, the model got the answer without the question.
- A sub-agent run that cannot start (for example, its model is no longer on your list) is now a failed task. Before, the sub-agent stayed busy for good, and waiting for it froze the process.
- A `ModelProvider.*` result used as `dynamicSubagents.model` or as a sub-agent's `model` now keeps its key, address and thinking level. Before, workers lost them and failed with a missing address. A helper with its own address no longer gets the main agent's key or headers, even when both name the same provider.
- Sub-agents written as data now have the main agent's `maxTurns` and `serviceTier`, as dynamic workers do. Before, they had unlimited turns and the default tier.
- On Google, a reply that comes back `failed`, or a turn cut short right after you switched from another provider, no longer leaves the conversation chained to the wrong turn.
- On Google, a reply that the history does not get (an empty one, or one that passed a budget or token limit) no longer stays the end of the chain. Before, the next run sent tool results Google had already answered.
- Two `Agent`s with the same `sessionId` no longer share one Google conversation, and closing or resetting one no longer clears the other's. A new `Agent` on a `sessionId` another one used sends its history once, instead of continuing the old chain.
- With Claude, map fields (`z.record`, an object with free keys) in structured output or strict tools are no longer forced empty. The output is asked for in the prompt, or the tool is sent without `strict`, with a `provider_warning`.
- With Claude and OpenAI, the reasoning of earlier turns is now sent back, and a `steer` or a background wake no longer drops the running tool loop's reasoning. Input token counts are higher than before (mostly cache reads). `providerSteps` in saved history gains a `prefix` field with Claude.
- OpenAI now gets local files and bytes as `file_data` with a `filename` (`file.pdf` when the part has none), not as a data URL in `file_url`, which has a length limit.
- A prompt the SDK refuses before any request (a `ValidationError`, for example a video the model cannot read) is no longer left in the history, where it failed every later run. `onFailure: "keep"` leaves it.
- `stream()` reports a failure after `onFailure` has been applied. Before, you could get the error first, and a run started at once could be undone by the rollback.
- You can switch to a model that reads less in the same conversation. Images, audio, video and documents of turns already answered are sent as a short note (the `mediaOmitted` prompt) to a model that cannot read them; the history keeps them. Such a part in a new prompt is still refused.
- On OpenRouter and compatible endpoints, a stream that stops half way, with no `finish_reason`, usage or `[DONE]`, now fails as a retryable `incomplete_stream`. Before, the half answer was returned as a finished one.
- On compatible endpoints, an `error` sent as plain text is now reported, in a stream and in a whole reply.

## Upgrading to 1.7.5

1.7.5 fixes more bugs, most of them about wrong or doubled charges, lost history and sessions that share one `Agent`. No public name, option or file format changes.

A few fixes change what a program sees. Check these before you upgrade:

- A run that passes `limits.deadlineMs` or another run limit now fails in cases where it used to succeed.
- `reset()` and `importSession()` throw a `ValidationError` during a run.
- With several `sessionId`s on one `Agent`, a sub-agent is visible only to the session that started it.
- Costs for long inputs change, so a `budget` may stop work sooner or later than before.

All the fixes:

- A `run()` whose request times out now cancels that request and sends nothing more. Before, the provider code went on retrying after the run had failed, and each of those requests could be billed. OpenRouter's `generate()`, called directly, now gives `timeoutMs` to each attempt and retries a timed-out one, as the other providers do. Before, one timer covered the whole call.
- `saveSessionDir` names media files by a hash of their bytes, such as `media/image-h3fa1….png`, not `image-001.png`. Before, saving a loaded session deleted the pictures it still used, and a crash while saving could show one picture in the place of another. Sessions saved earlier load as before.
- Costs for long inputs now follow the catalog's price tiers. Before, a tier below 200,000 tokens was ignored (`claude-haiku-5-5` was charged a fifth of its price from 100,000 to 200,000 tokens), a tier at 272,000 started at 200,000 (current OpenAI models were charged double in between), and cache writes kept the base price. Budgets and `usage.cost` follow the corrected figures.
- A scheduled action is no longer lost when its agent is late. A process without that `Agent` now waits until more than a minute past the delivery time before it marks the action `missed`, and the owner carries out `onMissed` on an action marked that way. Before, the mark came the moment delivery was due and `onMissed` never ran. Actions already stuck in `missed` with an `onMissed` rule are resolved the next time their agent runs.
- A restored conversation with pictures now works with `fileAccess.roots` set and after its folder is moved. Before, the run after a restart failed with a path outside the roots, and a saved folder that was moved still pointed at the old place. The agent's own session `media/` folder is now always allowed in its conversation.
- With several sessions on one `Agent` (the `sessionId` run option), a sub-agent now belongs to the session that started it. Before, any session's model could list, message and steer it, a named session could copy the Agent's own conversation into a sub-agent with `history`, and a named session's sub-agent answers were saved in the Agent's own session file. `agent.workers` in your code still sees them all.
- A very long error message from a tool no longer freezes the process. Before, the scrub that removes URL passwords took about 12 seconds on 80,000 letters in a row, during which no timeout or abort could fire.
- A `generateDecision` call that times out now cancels its request. Before, the request went on being retried in the background after you had the `TimeoutError`, and each attempt could be billed.
- `generateVideo` sends the request that starts a video again only after a 429 or a connection that was never made. Before, a timeout, a 500 or a 502 sent it again although the provider may have accepted it, so two videos could be billed. Such an error now reaches you, and the video may still be made at the provider.
- A run that fails after `beforeRequest` replaced the history now gets its run records back along with its messages. Before, earlier runs' records and timings were deleted, and the failed run pointed at the wrong message.
- With `output`, a streamed answer that does not parse is now rolled back as on `run()`. Before, the bad answer stayed in the history, whatever `onFailure` said.
- `ask(prompt, { stream: true, onDelta })` calls `onDelta` and `onThinkingDelta` once for each piece. Before, both were called twice.
- `reset()` now saves at once, and cancels the conversation's running sub-agents and drops results not yet delivered. Before, a restart could bring the old conversation back, and an old sub-agent's answer arrived in the new one. `reset()` during a run of that conversation, and `importSession()` during any run, now throw a `ValidationError`; before, they broke the run.
- The run limits (`maxTurns`, `deadlineMs`, `maxToolCallsPerRun`, `maxTotalTokens`) now hold over a whole run, automatic retries included, and `durationMs` and the turn timings cover every attempt. Before, each retry started them again, so a run could use several times its limits. A request that failed does not count as a turn.
- When every retry fails, `err.partial` now reports the tool calls, results, sub-agents, turns and tokens of all attempts. Before, it held the last attempt's only.
- A `run()` or `stream()` made right after an answer now goes behind the prompts already waiting. Before, it could start first, ahead of queued prompts, late steers and `interrupt` messages.
- `limits.deadlineMs` now stops a model call or tool that is still running, and the run fails with `BudgetExceededError`. Before, it was checked only between turns, so a slow call ran past it and could still succeed.
- `workers.cancel()` on a sub-agent whose own run has just ended now cancels it: the task is saved as cancelled and nothing is delivered. Before, it was recorded as completed and woke the main agent.
- Two `workers.message()` calls made at once to a worker that is not loaded now start one task and refuse the other with a `ValidationError`; before, both ran and one conversation was lost. A `spawn()` or `message()` overtaken by `close()` now fails instead of starting a paid model call.
- `close()` now saves what a running fixed sub-agent has spent, and marks running background tasks cancelled, before it lets go of the session folder. Before, that spending vanished from the totals after reopening, and the task records were written later.

## Upgrading to 1.7.0

1.7.0 fixes bugs, most of them about money, lost or repeated work, and data crossing between sessions. No name was removed or renamed; `onWake` info and saved background tasks gain a `sessionId` field, and saved `fixedUsage` entries a `runs` list.

A few fixes change what a program sees. Check these before you upgrade:

- `base_urls` in `configs.json` is read only when `setConfigs` lists it in `editable` (a security fix).
- A cancelled stream rejects once its run has stopped, not the instant you call `cancel()`.
- `budget` now holds for background sub-agents, and fixed `subagents` count toward `maxTotalSubagents`.
- A sub-agent that starts its own sub-agents reads their answers, which adds at least one model turn.

- **Tool results of one session stay in that session.** When one `Agent` served several `sessionId`s, a finished tool call of a named session was also saved with the Agent's own session, and could later answer a call with the same id there. A named session's results now stay with its own run and are not saved.
- **Waiting prompts of another session are no longer saved.** A queued prompt or a waiting steer of a named session was saved without its `sessionId`, so after a restart `resume()` ran it in the Agent's own session. Only the Agent's own session's waiting prompts are saved now.
- **A sub-agent's result goes back to the session that started it.** A result started by a named session was delivered into the Agent's own session, and could start a second run beside another session's. It is now delivered only into its own session, waiting while another session runs; `info.sessionId` in `onWake` says which. After a restart, results for a named session are dropped.
- **The `fileAccess` check follows links as the file read does.** A path such as `root/link/../secret` passed the check while the read opened a file outside the roots; it is now refused. A file whose name starts with two dots (`..notes`) inside a root is no longer refused. A `data:` string that is not `data:<type>;base64,<data>` is refused and never read as a file path.
- **Security fix: `base_urls` is no longer read from `configs.json` unless you allow it.** A `.agent-accel/configs.json` shipped inside a downloaded project could send your API key to another server. In a program that never calls `setConfigs`, the file's `base_urls` is now ignored with a `config.file_ignored_key` warning, and `setConfig("base_urls", ...)` throws. This changes documented behaviour. If your program relies on the file, add `setConfigs({ editable: ["base_urls"] })`; setting `editable` also limits the file to the keys you list, so list the others you use. Addresses set in code are unaffected.
- **`image.edit()` with another provider's model no longer reuses the first call's key.** The `apiKey`, `baseUrl` and `headers` of the call that made the picture were sent to the new provider. They now carry over only to a model of the same provider; pass `apiKey` for the other one if it is not in the environment.
- **A tagged model of your own server is no longer sent to OpenRouter.** `ollama/qwen2.5:7b`, or any `prefix/model:tag` with your `baseUrl`, went to OpenRouter unless a `base_urls` entry or `<PREFIX>_API_KEY` existed, which sent your OpenRouter key to your server, or your prompt and another key to OpenRouter. It now goes to your server. A local runtime with no address is now a setup error. If you meant OpenRouter, write `openrouter/vendor/model:variant`.
- **A retried run no longer repeats tools or loses steered messages.** `onFailure` was applied before each retry. With `"rollback"` a tool that had run was forgotten and called again, and with `"auto"` a message added by `steer()` or `onYield` vanished while its promise still resolved. The history is now kept between attempts, and `onFailure` applies once, after the last one has failed.
- **A forced `toolChoice` is not forced again on a retry or a resume.** `"required"` and `{ tool }` were applied to the first turn of every retried or resumed run, so a tool that had already run was called again. Once the run has called a tool, the model now decides.
- **A resumed call is no longer answered with an earlier call's result.** Saved results were matched by call id across a whole run, and some models use `call_0` again in each turn. After a crash the new call was skipped and the model got the old result. Saved results now cover only the turn that was cut off.
- **A tool call of a cut-off reply no longer runs with empty or half arguments.** After an output limit, a refusal or a content filter, a call whose arguments had not arrived ran with `{}` (all providers), and Claude ran a half-written call after a full context window. The model is now told to call again. A finished call that Claude followed with text is no longer skipped.
- **A cancelled stream rejects once its run has stopped.** `stream.cancel()` failed the stream at once while the run was still working: a late hook or tool result could overwrite or mix into the next run's history, and the error had no `partial`. It now rejects when the run has stopped, with `err.partial`, the same as `run()`. An interrupted stream's error carries the interrupt's reason as its message, as `run()` does.
- **A stop during `onYield` is an abort.** `interrupt()` while the hook ran could still give a normal result.
- **A sub-agent's answer is no longer lost when the run it joined fails, or in a crash.** It was marked delivered before the history holding it was saved, and a rollback removed it. It now stays through a rollback and is marked only after saving. One a run could not take because it ended first gets a wake turn with `onWake`, instead of a silent follow-up run. Results no longer count toward `maxSteers` or `steerPendingCount`, so a burst of them is not dropped and cannot refuse your own `steer()`.
- **A sub-agent now reads the answers of its own sub-agents.** They were dropped: the nested calls were paid for, and you got the middle one's "waiting" reply. Its task now lasts until they answer, which costs it at least one more model turn and makes it take longer. A `steer` sent while it waits is no longer ignored.
- **`budget` now holds for background sub-agents.** Their spending was wiped by the next run's reset, and fixed `subagents` never counted toward `maxTotalSubagents`: a capped agent could go far past its cap. The count now lasts until they settle, every turn of theirs is checked, and `maxDurationMs` covers them too, so work that used to slip through can now stop with `Budget exceeded`. A sub-agent started from code long after a run is no longer refused because of that run's `maxDurationMs`.
- **The chat cap holds after a restart, and fixed sub-agents are counted once.** A sub-agent started before the first run, or recovered after a crash, was checked against zero, and a fixed one still running at the crash was missing from the total. A crash just before a fixed run's task was marked done also added its spending twice. `fixedUsage` entries now list the runs they hold (`runs`).
- **A Gemini long answer the SDK gives up on is cancelled at Google.** Only your own abort cancelled it, so a job whose status checks or reconnects kept failing ran on and billed unread, and each run retry started another. It is now cancelled when the SDK gives up, after five failed checks in a row. Earlier releases said such a job keeps running.
- **A model id that starts with its provider's name reaches the provider whole.** `groq/groq/compound` asked for `compound` and `openrouter/openrouter/free` for `free`. A model name with a part missing (`groq/`, `/llama`) and an empty or slash-containing prefix in `ensureCustomProvider` are now a `ConfigError` straight away.

## Upgrading to 1.6.0

1.6.0 reports the whole time a task took on its final answer. When an agent hands work to background sub-agents, the run that writes the answer is short, so its `timing.durationMs` hid the minutes the sub-agents worked. It is an additive release under `1.x` semantic versioning ([Versioning](versioning.md)): nothing was removed or renamed, and nothing changes for code that does not read the new field.

- **The whole time of a task: `res.timing.work`.** When an agent hands work to background sub-agents, `res.timing.durationMs` of the run that writes the final answer covers that run only (30 seconds for a task that took 10 minutes 40 seconds). `RunTimingTrace` has a new optional field `work` (`WorkTimingTrace`, a new exported type): the wall-clock time from the first prompt to the run that ends the task, `durationMs`, split into `activeMs` (inside runs) and `waitingMs` (waiting for sub-agents). The clock keeps going after a run that ends with `stop` while a sub-agent that will report back is still running, or a prompt is waiting, and stops on the run that ends with neither, or when nothing is left and no run will come (the sub-agents were cancelled, the waiting prompt was dropped, the agent was closed). An open task is saved, so it survives a crash or restart (the time the program was down counts as waiting). Nothing about `durationMs` changed. See [Worked for](guides/usage-and-cost.md#worked-for-the-whole-time-of-a-task).
- **It is saved with the session.** `session.json` carries it in `runs[].timing.work`, and `journal.ndjson` gets a line `{ t: "work", id, w }` for an earlier run whose task ended later. A session saved by an older `1.x` loads as before, with no `work` on its runs. A session saved by 1.6.0 also loads in 1.5.x, which ignores what it does not know.
- **A run that was retried keeps its timing.** The response of a run that succeeded after `runRetries` had no `timing` at all. It now carries the timing of the attempt that succeeded.

## Upgrading to 1.5.0

1.5.0 introduced a **breaking behavior change** in sub-agent orchestration (it was not purely additive): `agent.workers.spawn()` and `agent.workers.message()` changed from returning `Promise<WorkerReply>` to returning `Promise<WorkerLaunch>`, and sub-agent tools stopped waiting for completion. Code written for `1.0.0`–`1.4.x` that awaits a reply directly from `spawn()`, `message()`, or a sub-agent tool must be updated. No options or public names were removed:

- **Non-blocking background sub-agents with mid-run steering and automatic idle wake-up.**
  - Both fixed (`subagents: [...]`) and dynamic (`subagents` tool / `agent.workers`) sub-agents now launch asynchronously in the background by default and return a launch confirmation (`[worker <id>] started in background (task <taskId>).`) so user conversation with the main agent never blocks.
  - Programmatic callers of `agent.workers.spawn` and `agent.workers.message` receive a `WorkerLaunch` immediately; call `await agent.workers.wait(launch.id)` or `await agent.workers.waitAll()` / `await agent.waitForSubagents()` when waiting explicitly, or subscribe with `AgentConfig.onWake` / `agent.onWake((stream, info) => ...)` and `await agent.waitForIdle()` to let the parent wake automatically when workers settle.
  - Redirect active workers mid-turn with `subagents({ command: "steer", id, task })`, `<fixedWorker>({ id, task })`, or `agent.workers.steer(id, text)`.
  - Durable background state persists under `<session>/background/<taskId>.json` (`BackgroundTaskStore`), surviving crashes and `SIGKILL` restarts for wake-enabled workers and undelivered results (`{ wake: true }`).
  - System prompts, tool lists, earlier turn messages, and Google Interactions `previous_interaction_id` chains stay append-only so prompt caches stay hot; `"implicit"` `cache` propagates to all workers and explicit TTLs propagate on matching providers.
- **Full per-turn and per-action timing traces (`res.timing`, `agent.timings()`).**
  - Every `AgentResponse`, `err.partial`, `AgentTurnEvent`, `ToolResultRecord`, `SubAgentExecutionMetadata`, and `BackgroundTaskRecord` carries monotonic timings (`RunTimingTrace`, `TurnTimingTrace`, `ToolCallTimingTrace`, `SubagentTimingRef`) measuring setup, hooks, concurrency waits, first byte, thinking, output, tool attempts (`backgroundTaskId`), and settled worker breakdown.
  - Per-turn timing appends to `journal.ndjson` and rolls up into `session.json`, exposed via `agent.timings()`.

## Upgrading to 1.0.0

1.0.0 is the first stable release: from here on, a minor or patch release never breaks code written for `1.x` ([Versioning](versioning.md)). Before making that promise, it removes what was kept only for older code. Every option has one name, saved sessions and folder locks are read in today's format only, the SDK prints nothing, and a few types lose fields that were never set or that repeated another field. Nothing new was added. The changes, in this order:

- **Every option has one name.** The second names are gone. They are not read any more, so TypeScript reports one left in your code as an unknown property:

  | Removed | Use |
  |---|---|
  | `thinkingLevel` (on the `Agent`, on a run, on `dynamicSubagents`, in the `ModelProvider.*` options, on `ModelProviderInstance` and on `formatBar`) | `thinking` |
  | `subagentModel` | `dynamicSubagents.model` |
  | `midSession.mode` | `midSession.whenBusy` |
  | Tool option `maxTries` | `maxAttempts` |
  | Tool option `redact` | `redactError` |
  | `ModelProvider.Custom`, `ModelProvider.Generic` | `ModelProvider.OpenAICompatible` |
  | The type `WhenBusyMode` | `MidSessionMode` |

  For example, write `new Agent({ model, thinking: "high" })`. In plain JavaScript an old name is ignored, so search your code for the names in the left column.
- `ModelProviderConfig` is the type of the helpers' third argument: `{ thinking?, baseUrl? }`. It had an `apiKey` that nothing read; the key is the second argument.
- `maxAttempts` on a hand-written tool definition (one not made with `tool()`) is now read. Before, only `tool()` passed it on.
- The checks that refused `allowedModels` (removed in 0.7.0) and `dynamicSubagents.timeout` / `modelMaySetTimeout` (removed in 0.5.5) are gone too: those names are now ignored like any unknown key.
- **Saved sessions store the reasoning level as `thinking`.** A session saved by 0.9.x still loads with its whole conversation, but its saved level is not read: the `Agent`'s own `thinking` applies. Only the format the SDK writes since 0.5.1 is read (`version: 1`). A session file from an older version (the JSON-lines file, a file without `version`, the `{ retention }` cache object or `metrics` totals) no longer loads: it is set aside as `*.corrupt-<time>` and a new conversation starts. Open and save it once with 0.9.9 first. `PersistedAgentSession` lost its `instructions` field, which the SDK stopped writing long ago (`systemPrompt` holds it).
- `StreamEventType` lists only the events the SDK sends. The six names it never sent (`text_start`, `text_end`, `thinking_start`, `thinking_end`, `tool_call_start`, `tool_call_delta`) and the `schemaVersion` field of `StreamEvent`, which it never set, are removed. A `switch` on them no longer compiles; delete those cases.
- `ModelSpec` gives a model's limits one name each: `contextWindow` and `maxOutputTokens`. Its `limit` field, an optional copy of the same two numbers, is removed. Write `spec.contextWindow` for `spec.limit.context`, and `spec.maxOutputTokens` for `spec.limit.output`. The catalog's own entry is still in `spec.raw`. A spec passed to `registerModel` drops `limit` too.
- **Provider warnings are no longer printed.** A `provider_warning` (an option a provider cannot apply, for example `cache: "1h"` on Google) was sent to the telemetry bus and also written with `console.warn`. Now it goes to the bus only, so the SDK prints nothing at all. To see the warnings, listen on the bus: `telemetryBus.onEvent((e) => { if (e.level === "warn") console.warn(e.message); })`. See [Errors and telemetry](guides/errors-and-telemetry.md#telemetry).
- The `opencode/` and `opencode-go/` prefixes are no longer refused with "has been removed". They are custom prefixes like any other, so without a `base_urls` entry a request fails with the usual `ConfigError` before anything is sent.
- A catalog refresh no longer deletes the `models.dev.json` that versions before 0.6.8 left in `<home>/catalog/`. It has never been read since then; delete it by hand if it is there.
- `jobId` is now in the type of every SDK error (`AgentAccelError`), so `err instanceof TimeoutError && err.jobId` needs no cast. Nothing changes at run time: it is still set only on errors of a video call, and not enumerable.
- **Stop every 0.9.x program before a 1.0 program uses the same session folders.** A session lock is judged by its heartbeat only: a lock not refreshed for 120 seconds is taken over, from this machine or another one. A lock written by 0.9.8 or older is never refreshed, so it counts as silent after 120 seconds even while that old program still runs, and two programs would then write the same conversation. Locks written by 0.9.9 have a heartbeat and are fine. The `heartbeatMs` field is no longer written into the lock file.
- `ModelCapabilities.modalities` is removed. It was one list that mixed what a model reads with what it writes. Read `spec.modalities.input` or `spec.modalities.output` instead.
- A `__proto__` key in model output is kept as data when a conversation is copied. The deep copy used for a checkpoint, a rollback, the history a worker inherits and a saved worker trace made it the copy's prototype and dropped the key, so the copy of a tool call's arguments could inherit properties the model had put under `__proto__`. Nothing global was ever changed, and the copies the SDK made for logs and tool results already kept the key (0.9.7). Nothing to change in your code.
- An embedding, picture, decision or video call whose provider answers HTTP 200 with a body that is not a JSON object (`null`, a list, a string) now fails as a retryable 502 `ProviderError`, like the chat calls do since 0.9.0, and is tried again under `retry`. Before, `null` failed at once with the engine's own message (`null is not an object`), and a list or a string failed as an unusable or empty reply; none of them was retried.

## Upgrading to 0.9.9

0.9.9 finishes the settings, storage and media fixes before 1.0. An `Agent` with its own `home` reads its saved model from that home, provider names are read one way everywhere, and the concurrency limiter keeps its state when the setting changes. Folder locks have a heartbeat, so a lock left on another machine is taken over. Streams and requests release what they hold. Photos, wrapped base64, PDFs and audio are recognized and mapped correctly. Tool-call ids never merge, and an imported history with plain-string messages is rebuilt as written. `SessionTelemetry` keeps unknown costs unknown. Nothing was removed. Five changes throw where code used to run:
- two keys for one provider in the settings;
- an `ensureCustomProvider` call whose options differ from the existing provider's;
- audio other than WAV or MP3 on an OpenAI-compatible service;
- a Zod schema with a type JSON cannot carry, such as `z.date()` (`z.coerce.date()` keeps working);
- a local media file over 200 MB, or a path that is not a file.

One change is to a type: `SessionTelemetry.add()` now returns `number | undefined`. If you use any of these, build `ProviderError`s yourself, or share session folders between machines, read the list below.

**Behavior that changed**

- An `Agent` built with its own `home` now reads the saved model choice, `model` and `sub_agent_model`, from `configs.json` in that `home`. Before, it read the file of the process-wide home (`setHome()` or `.agent-accel/`), so every agent of the process got the same saved choice, whatever its `home`. `setModel` and `setSubAgentModel` take `{ home }` to save there: `setModel("google/gemini-4-argon", { home })`. Without it they still save in the process-wide home, which agents without their own `home` read as before. The settings in `configs.json` are still read from the process-wide home only.
- Provider names are read one way everywhere: in any case, and `gemini` as `google`. `setModels` now accepts `default.model: "gemini/..."` or `"Google/..."` for a listed Google model (before, it was refused as not in the list), and `setModel` saves that form. `concurrency.per_provider` and `base_urls` keys such as `OpenAI` or `gemini` now apply to `openai` and `google`. Before, a `per_provider` key in another case set no limit at all. Two keys for one provider (`google` and `gemini`, or `openai` and `OpenAI`) in the model list, `per_provider` or `base_urls` are now a `ConfigError`. Before, one silently replaced the other.
- `ensureCustomProvider(prefix, { apiKey })` now keeps the key and sends it. Before, it was dropped. A later call with another `baseUrl` or `apiKey` now throws a `ConfigError`, also when a model created the provider first without one. Before, that `baseUrl` was ignored without a word and the requests failed with "Missing base URL".
- `ModelProvider.GoogleGenAI("gemini/<id>")` now gives `google/<id>`. Before, it gave `google/gemini/<id>`, which the provider refused. The other helpers no longer add their prefix twice when the id starts with it in another case.
- A custom prefix without a base URL whose whole model string is an OpenRouter model (`meta-llama/llama-3.3-70b-instruct`) now says to write `openrouter/` in front.
- Changing the `concurrency` setting while calls run now keeps the limiter's state. Calls already running count against the new limit, calls waiting keep their place, and a 429 pause holds. Before, the new limit started from zero, so up to twice the limit could run for a while, waiting calls stayed behind the old limit until a running call ended, and pauses were lost. Calls made with no limit are now counted too, so a limit turned on later counts them, and `getConcurrencyStatus()` shows them in `active` and `byProvider` (before, both stayed 0 while no limit was set).
- `telemetry: { persist: true }` now creates the home folder when the `Agent` is built. Before, when the home did not exist yet, as in a new project with a stateless `Agent`, the first event found no folder, and nothing was written for the life of the process.
- A rare race between processes that share a home is closed. A process that stalled for over 30 s while holding a short lock (a `.mutex`, such as a scheduled action's) is taken over by another process, as before, but no longer deletes that process's lock when it resumes. Before, a third process could then enter while the second still held the lock.
- A timeout longer than a timer can wait, about 24.8 days (2,147,483,647 ms), now means no timeout. Before, it fired at once: every request, stream, tool call, scheduled run or one-call request with such a limit failed with a `TimeoutError` straight away. This covers the network timeouts in `limits`, a tool's `timeoutMs`, a scheduled action's time limit and the `timeoutMs` of the one-call functions.
- An OpenAI-compatible service whose `headers` carry `x-api-key`, `api-key` or `x-goog-api-key` (a gateway) no longer needs an API key. Before, only `Authorization` and `cf-aig-authorization` counted, and the call failed with a missing-key `ConfigError`.
- Streams release what they hold when they end early. A stream whose event handling fails now closes its connection at once. Before, it stayed open until the memory was collected. One stream event over 64 MB stops the stream with a `ProviderError` that is not retried, like the 64 MB limit of a whole reply. Each request no longer leaves a listener on the run's `signal`, and an aborted one-call request (`generateImage`, `generateEmbedding`, `generateDecision`) stops its timer at once.
- A local media file over 200 MB, the same cap as a URL the SDK downloads, now throws `ValidationError` before it is read, and so does a path that is not a regular file (a folder, a device, a pipe). Before, any file was read whole into memory, and a pipe or device could be read without end. Pass a link the provider fetches itself for a bigger file.
- HEIC, HEIF and AVIF photos passed as bytes, base64 or a file are now `image/heic`, `image/heif` or `image/avif`. Before, they were sent as `video/mp4`. A `.heic`, `.heif` or `.avif` file name now gives the image type too.
- Base64 wrapped over several lines (every 76 characters, as MIME writes it) is now always read as base64. Before, `fileAccess.roots` refused it as a path outside the roots, and a saved session kept it inline instead of in `media/`.
- An MP4 whose header says its length is unknown (every bit set) now has no length, so the video length checks leave it to the provider. Before, it read as a very long clip (up to about 50 days), and the length check refused it.
- On Anthropic, `maxOutputTokens: Infinity` now sends the model's own output cap. Before, it was sent as `max_tokens: null`, which is not a valid cap (the field must be a whole number). A PDF or image whose type carries parameters (`application/pdf; charset=binary`) is now recognized. Before, it was refused as an unknown type.
- An OpenAI-compatible service now takes audio as WAV or MP3 only, the two formats of Chat Completions audio input. Other audio throws a `ValidationError` before the network. Before, OGG, FLAC, M4A and audio of unknown type were sent labelled as MP3.
- The input check before the network now asks for the model's document input only for a PDF file, or a file whose type cannot be told. Before, every file needed it, so a text or CSV file was refused on a model without PDF input. Pictures, sound and video that a tool returned in its result are now checked too. Before, they reached the provider unchecked. A `.txt`, `.csv` or `.md` file name now gives a text type instead of `application/octet-stream`.
- A history with plain-string messages (imported or written by hand) is now rebuilt correctly. A `"tool"` message whose content is a string answers the next call of its tool. Before, an Agent replaced it with an "interrupted" error, and a direct OpenAI-compatible call dropped it. On OpenRouter and OpenAI-compatible services, an assistant reply written as a string after a tool result no longer gets an extra bridge turn before the next user message.
- `new ProviderError(message, { status })` without `retryable` is now retryable when the status is 408, 425, 429, 500, 502, 503 or 504. Before, it was never retried, so a custom provider that threw a 503 failed at once. `provider`, `model`, `status` and `requestId` set only inside `context` are now kept; before, they were replaced by `undefined`. A `ProviderError` message is now always one line: OpenRouter's raw detail is joined with ` | ` and line breaks in a provider's text become ` | `. An `AbortError` now carries a string reason given to `abort("...")` as its message; before, only an error reason was used.
- A Zod schema that cannot be converted to JSON Schema now throws a `ValidationError` with Zod's reason, for structured output (when the Agent is created) and for a tool's `input` (when a run starts, before any request). Before, it was replaced without a word: a date or a bigint became a string, and a top-level date, an array or a union became an empty object, so the reply could never match. Use JSON types (`z.iso.datetime()` for a date) or give a JSON Schema (a tool's `parameters`). `z.coerce.date()` and `z.coerce.bigint()` keep working: the model is asked for an ISO date-time string or a string, which they parse. A transform is now described by its input side. A schema that is not Zod 4 and whose object shape cannot be read is refused too.
- Google requests now send `User-Agent` and `x-goog-api-client`, as the other adapters already did. This covers chat, pictures, videos, embeddings and decisions. `x-goog-api-client` is now `agent-accelerator/<version>` instead of `agent-accel/1.0`.
- A tool-call id that a provider's wire cannot take as it is (a character outside letters, digits, `_` and `-`, too long, or, on OpenAI, ending in `_`) now keeps its readable part plus a hash of the whole id. Before, ids that differed only there became one (`call_1` and `call_1_` on OpenAI; `a.b` and `a_b` everywhere), so a result could answer the wrong call. Valid ids are unchanged. A changed id from a reply, such as `call:1.a` on OpenRouter, is now saved as `call_1_a_` plus 8 hex characters instead of `call_1_a`.
- A session folder lock now has a heartbeat: the holder refreshes the lock file's modification time every 10 seconds, and a lock silent for more than 120 seconds is taken over from any machine. Before, a lock from another machine (a folder moved after a crash, a renamed host) was never taken over and had to be deleted by hand. A live process on the same machine whose heartbeat stopped (it hung) now loses its lock too. A lock written by an older version has no heartbeat and keeps the old rules. A lock from another machine whose process had the same pid as this one is no longer taken over as this process's own.
- `SessionTelemetry` keeps unknown costs unknown, as `usageReport()` does. `add()` returns `undefined` for a turn whose cost is unknown, instead of `0`. Such a turn is counted in the new `totals.unpricedTurns` and left out of `totals.cost`. `formatBar()` shows `+ unknown` or `cost unknown` instead of `$0.00`, and `context unknown` instead of a 1M window for a model the catalog does not know. A reported cost of 0 stays a known zero. Totals saved before have no `unpricedTurns` and read it as 0.

## Upgrading to 0.9.8

0.9.8 keeps paid results when a generator fails, and retries scheduled runs correctly. A budget stop of `generateImage` or `generateEmbedding` keeps every picture or vector that was paid for, a Google video whose download failed can be fetched again with `resumeVideo`, and a video job holds a provider slot only while one of its requests runs. Scheduled runs retry only failures that may pass, with a wait, and a run overdue after the machine slept follows its `onMissed` rule. Nothing was removed. One change throws where code used to run: a `refreshModelCatalog` `ttlMs` that is not a number above 0. If you read `error.partial` of a generator, use scheduled actions with `retries` or `onMissed`, set `concurrency` with video jobs, or run `bun run update-models` in a script, read the list below.

**Behavior that changed**

- When `budget.maxCostUsd` stops `generateImage` or `generateEmbedding`, `error.partial` now has every picture or vector that was paid for: `{ images, usage }` or `{ vectors, usage }`. Before, it held the raw reply of the one request that crossed the budget, and the pictures or vectors of the requests that had already finished were lost. Every failure now also puts the usage of the finished requests on `error.partial.usage`. A picture from `error.partial.images` can now be edited: before, `edit()` on it threw `ConfigError`. A shortened vector in `error.partial.vectors` is now length 1, as in a result.
- On Google, an error after the video interaction exists now always carries `error.jobId`, the interaction id, and `resumeVideo` now works for Google models: it reads the interaction again and downloads its clip, without making a new one. Before, a 1080p or 4K clip whose download failed had no job id and could not be fetched again, although it was paid for, and `resumeVideo` threw `ConfigError` for every Google model.
- With the `concurrency` setting, `generateVideo` and `resumeVideo` now hold a provider slot only while one of their requests is running, not for the whole job. Before, a job held its slot for minutes, polling included, so with `per_provider: { openrouter: 2 }` two video jobs blocked every OpenRouter chat call until they ended. A job may now wait for a slot before each of its requests, behind other calls to the same provider.
- `imageTool` now claims each file name before it saves, so two calls, or two programs sharing the folder, that save a picture with the same prompt at the same time get `logo-1.png` and `logo-2.png`. Before, both could pick `logo-1.png`, and one picture overwrote the other.
- A scheduled action's `retries` now applies only to a run that failed for a reason that may pass (the provider is down or busy, a timeout, a cut stream), and the attempts wait 5 s, 15 s, then 45 s apart. Before, every failure was retried at once, even a bad request, a missing key, a budget or the run's own time limit, which fail again. A run started with `run(id)`, or a missed run started with `onMissed: "run"`, now retries too, within its time limit. Before, it never retried, because its delivery time was its start time. The file format does not change.
- A scheduled run that a running process could not start until more than a minute after its delivery time, for example because the machine slept, is now missed exactly as after a restart: the `missed` event (reason `process_down`) and the action's `onMissed` rule. Before, it started late without `onMissed`. When the first late run ended within a second, as a run that fails at once while the network is still down does, each other occurrence that passed during the sleep then started too, one per second. Set `onMissed: "run"` to keep running a missed run when the program can.
- Two rare races between processes that share a home are closed. A process that stalled for over a minute while its scheduled run cooked no longer marks the action finished when its run ends, after another process has recovered the action and started a new run. A damaged `task.json` or `delivery.json` is moved aside only under the action's `.mutex`, so a file another process has just written is no longer moved aside in its place. Each tick also takes the owner of a due delivery from the files it has already read, instead of reading `task.json` again.
- After a restart, `agent.usageReport()` reads each saved worker from disk once. Before, every call loaded the session of every worker that was not running, nested workers included, so a long chat with many workers made each report slower. The numbers are unchanged.
- The OpenRouter lists of embedding, decision and video models now follow the `base_urls.openrouter` setting. Before, they were always read from openrouter.ai. Without any saved copy, a failed download is no longer tried again on every call: for 10 minutes the same error is thrown again. A list failure says whether it may pass (`retryable` is `false` for an HTTP 401 or 404, for example), and carries the HTTP `status`. The decision list without an OpenRouter key throws a `ConfigError` before any request. Before, it was sent without a key and failed as a retryable HTTP 401. On images, embeddings, decisions and video, a 402 from OpenRouter's in-flight spending budget is now retried as on chat, and no longer says the account has too little credit.
- `resumeVideo` now ends at once when its `signal` aborts, as `generateVideo` does. Before, a call whose adapter did not stop by itself kept waiting until the adapter answered. `limits.inputVideoSeconds` of a video model now says that it is the longest clip the model edits (15 s on Google). An extension may take a longer clip, so the SDK does not check it.
- Three catalog fixes:
  - `getModelsForProvider` lists a model registered with `registerModel` in place of the catalog model with the same id, as the lookups already did. Before, it listed the catalog version.
  - `refreshModelCatalog()` still keeps the saved catalog when its download fails, but its status now has `error` with the reason, and `bun run update-models` exits with code 1. Before, it printed "Successfully downloaded" with the old count, or with 0 models when nothing was saved.
  - A `ttlMs` that is not a number of milliseconds above 0 (`NaN`, `0`, `Infinity`) throws a `ValidationError`. Before, `NaN` was saved as `null`.

## Upgrading to 0.9.7

0.9.7 recovers worker answers after a crash and checks tools more strictly. A worker call replayed after a crash returns the answer the worker had saved, and worker traces and events keep each turn apart and name the call that started them. Tool names, prompt overrides and `maxConcurrency` are checked or applied as documented, the model gets clearer tool errors, and tool errors and audit records keep no paths or secrets. Nothing was removed. Two changes throw where code used to run: a `tools` key that is not a valid tool name, and a prompt override without a required placeholder. If you name tools by their keys, override prompts, set `maxConcurrency`, replace results in `afterTool`, or read `res.raw`, read the list below.

**Behavior that changed**

- A worker call replayed after a crash (`workers.spawn` or `workers.message` with the same `callId`, which the `subagents` tool passes) now returns the answer the worker had already saved. Before, when the process stopped after the worker saved its answer but before the note that its run ended, or when a tool had ended the worker's run with `ctx.stop`, the call failed with "the worker had nothing to resume", and the parent's model was told that work which had finished had failed. A replayed call whose run failed or was aborted now returns an error again. Before, it returned the worker's answer to an earlier call as if it were the reply.
- A worker's live trace now keeps each model turn in steps of its own. Before, from the worker's second turn on, the text and thinking it streamed went into an extra step marked with the turn before, which also held the earlier turns' text and stayed `partial: true` after the run ended. `subagent_delta` events had the same problem: `partialText` and `partialThinking` held every turn so far instead of the current one. A finished step now keeps the first 2,000 characters of its text and of its thinking. Before, only a step that was never streamed was cut.
- New: the `subagent_delta` and `subagent_complete` stream events carry the `toolCallId` of the tool call that started the worker, and worker metadata (`AgentResponse.subagents`, a worker reply's `metadata`) now fills `parentRunId` and `rootRunId`, which were declared but always unset. `SubAgentExecutionMetadata` now declares the `runId` and `turnId` it always had. See [Reference](reference.md#worker-results).
- A bad request to the `subagents` tool (a missing field, an unknown worker id, too many open workers) is now an error result (`isError: true`) for hooks, `onTurn` and stream events. The model gets the same `Error: ...` text as before. A spawn that `budget.maxTotalSubagents` would allow but another budget refused, or whose worker could not be made, no longer counts toward `maxTotalSubagents`. The live trace store now holds 500 traces, as documented. Before, it held 250, and a trace read through one of its ids could still be dropped as the oldest. A `subscribeToSubAgent` made with a display id before the worker started now gets its updates.
- A tool name given only as a `tools` key (`tools: { "get.status": lookup }`, a tool without its own `name`) is now checked like a name given to `tool()`: it must match `^[a-zA-Z0-9_-]{1,64}$` and not be `__proto__`, or `new Agent` throws `ConfigError`. The same goes for `dynamicSubagents.tools` and for a list of tool objects with such a `name`. Before, the agent was created, and every request with the tool failed at the provider (HTTP 400). Rename the key, or give the tool a valid `name`. A key is not checked when the tool has a valid name of its own.
- A tool's `maxConcurrency` now holds for the whole process, as its documentation said. Before, it held only inside one batch of tool calls, so queued runs, other sessions, other agents with the same tool, fixed-worker copies and parallel workers each ran up to the limit at the same time. A call also keeps its slot until its `execute` ends: before, a call that timed out (or whose run was aborted) gave its slot up while a tool that ignores `ctx.signal` was still running. Calls of a tool with `maxConcurrency: 1` may now wait for each other across agents. An `imageTool` (its limit is 2) now makes at most 2 pictures at once in the process, for all the agents and workers that have it. Tools without `maxConcurrency` are unchanged.
- An `afterTool` hook that returns a new `result` now drops the pictures and files the tool returned with `toolContent`. Before, they were still sent with the new result, so a hook that redacted a result still sent its screenshot. To keep or replace them, return `parts` too (new: `{ result, parts }`, `parts: []` sends none). A schema error now shows the model the parameters a tool defined with a Zod `input` expects. Before, it showed them only for a tool with `parameters`. The repeat guard now treats `GetStatus` and `get_status` with the same arguments as the same call, so a model that changes only the case of the name is stopped on the third call in a row. `maxResultChars: Infinity` now keeps the whole result. Before, it was read as unset and cut at 20,000 characters.
- A prompt override that leaves out a required placeholder now throws `ConfigError` when the agent is built: `{{schema}}` in `structuredOutput`, `{{context}}` in `additionalContext`, `{{text}}` in `workerReplied`, `{{reason}}` in `workerFailed`, and `{{TOOLS}}` in `subagentsTool` and `scheduledActionsTool`. Before, the override was used as written and the value was silently lost: a `workerReplied` without `{{text}}` hid every worker's reply from the model. Add the placeholder to your text. The other placeholders stay optional.
- A tool error now has every absolute path removed before the model sees it: any POSIX path (`/tmp/…`, `/var/…`, `/app/…`, `/root/…`), Windows paths with either slash, UNC paths (`\\server\share`) and `file:` URLs become `[redacted-path]`. Before, only paths under `/home/`, `/Users/` and `C:\` were removed. A web URL is now kept whole. Before, a part of it that started with `/home/` was cut. The telemetry bus still gets the full message.
- The audit record (`res.raw`, `captureRaw`) now redacts more: headers whose name contains `auth` (`x-auth`, `Proxy-Authorization`), `password` or `passwd`, and, in every mode, the request URL's `user:password@` and the values of query parameters with a secret name (`?api-key=`, `?access_token=`, `?client_secret=`) or a key-like value. Before, such a URL was kept as it was, also with `captureRaw: "redacted"`. The redacted capture now keeps `response.badFrames`, the number of stream frames that could not be read. A `__proto__` key in model output (tool arguments in a tool log, or a tool result built from parsed JSON) now stays a plain key. Before, it was dropped and became the copied object's prototype.

## Upgrading to 0.9.6

0.9.6 keeps every steer, waiting prompt and saved conversation. A streamed steer gets its own stream and answer, and a steer or `onYield` message on the last turn is answered. Prompts that waited before a crash are listed and wait for `resume()`. A saved session continues when a new agent opens it, keeps its edits and media straight, loads with no size limit, and a hook can compact it. `agent.close()` releases an agent, and `stream()` checks and reports like `run()`. Nothing was removed. Some changes make code see other results. If you stream steers, use `onYield` with `maxTurns`, use `resume: "explicit"`, call `importSession`, rely on the session load limits, or open a new agent on a saved session, read the list below.

**Behavior that changed**

- `stream(prompt, { enqueue: "steer" })` now returns a stream of its own instead of the active run's stream. It carries the run's events from the moment the steer joins (`steer_injected` first) and ends with that run's response. If the run ends before the steer joins (a tool called `ctx.stop`, or the run failed), the stream carries the follow-up run that answers the steer. Before, the stream had already ended with the earlier answer and the steer's own answer was lost. Breaking out of the steer's stream no longer cancels the run: it drops the steer if it is still waiting. To stop the run, call `interrupt()`. The callbacks given with the steer (`onDelta`, `onEvent`, `onThinkingDelta`) now get only the steer's stream.
- A steer that arrives during the last turn `maxTurns` allows now becomes a follow-up run, and its promise resolves with that run's answer. Before, it was added to the history but never answered: the promise resolved with the answer from before the steer, and the next run found an unanswered message in the history. For the same reason, `onYield` is no longer called after the last allowed turn. Before, its `{ continue }` message was added to the history and never answered.
- With `resume: "explicit"`, prompts that were waiting when the process stopped (a steer or a queued follow-up) now wait for `resume()`. `interrupted()` lists them after the cut-off runs, with `waiting: true`, an empty `runId` and `startedAt: 0`. `pendingCount` counts them, and `clearQueue()` drops them. Before, `interrupted()` did not show them (it returned `[]` when no run was cut off), and they ran by themselves after the next `run()`, with nobody waiting for their answers. If you check `interrupted().length` before calling `resume()`, it now also counts these prompts. Automatic mode is unchanged.
- After a crash, a tool call that a run left open is no longer "finished" with the saved result of an earlier run's call that had the same id. Some endpoints give every run's calls the same short ids (`call_0`). When a run cut off such a call, loading the session took the earlier run's result for it, and `resume()` gave that old result to the model. A tool that is not replay-safe now gets the "interrupted" result, and a replay-safe one runs again, as for any other cut-off call.
- A waiting prompt with a picture or other media now comes back after a restart with the path of its file inside the session folder, as messages do. Before, `loadSessionDir(dir).session.pending` and the restored prompt kept the saved relative path (`media/image-h….png`). It was read against the current folder of the process, so the prompt failed to run (the file was not there, or `fileAccess.roots` refused it) or read another file.
- `importSession` into another session id now lets go of the old session. Its folder lock is removed once no other agent of the process uses it, so another process may open that conversation. Its folder is removed too when nothing was saved there, so `new Agent({ persist })` followed by `importSession(...)` no longer leaves an empty, locked `sessions/<random id>/` folder behind on every start. `agent.workers` lists the workers of the imported session instead of the old one's, and the old session's open workers are closed. Before, the old folder stayed locked until the process exited, and the old workers stayed.
- `importSession` with a session from `loadSessionDir` now takes the saved results of a cut-off run's finished tool calls and the prompts that were waiting. Like after a restart, the waiting prompts wait for `resume()`, which no longer repeats a finished tool call. Before, both were ignored: `resume()` gave finished calls an "interrupted" result or ran them again, and the waiting prompts were lost.
- After `importSession`, `agent.context.systemPrompt` holds the agent's own instructions, as every run sets it. Before, it held the saved `systemPrompt` until the next run replaced it, so an `exportSession()` in between saved the old one.
- New: `agent.close()` lets go of everything an agent holds (its folder lock, open workers, provider state, telemetry folder and scheduled-action registration), and `agent.isClosed` tells whether it was called. See [Agents](guides/agents.md#close-an-agent). `agent.workers.close(id)` now closes the worker's agent the same way, so its folder lock is released too. Before, it stayed until the process exited.
- `stream()` now makes the two checks `run()` makes after a tool batch. When the tokens of workers pass `limits.maxTotalTokens`, the run fails before another model call. Before, `stream()` paid for one more model turn first, or ended as a success on the last turn. An abort during the last turn's callbacks (an `onTurn` that aborts) now fails the stream with `AbortError`. Before, it ended as a success.
- An aborted run's `err.partial` now has everything a failed run's has (tool calls, tool results, workers and cost, besides usage, turns and text), on `run()` and `stream()`. Before, an abort kept only usage, turns and text. On `run()`, an abort that the provider reported with your own reason (`controller.abort(new Error("user left"))`) had zero usage and `turns: 0`. A stream aborted with a reason now fails with that reason's message, as `run()` does. Before, it said "Stream aborted".
- A saved session now writes a change to its history that keeps the number of messages: a message replaced by another object, or the same messages in another order. The SDK makes such a change itself when it repairs the order of tool results before a model call. Before, the journal compared only the number of messages and the last one, so the change reached the disk only at the next snapshot, and a crash before it brought back the old history.
- A session saved with `persist: { dir }` now deletes pictures and other media it no longer uses. When the journal is folded into a new snapshot, the `media/` files that neither the snapshot nor the waiting prompts name are removed. Before, a picture stayed on disk for good once it was saved, also after a `reset()`, a rollback or an import. Files that `saveSessionDir` writes (`image-3.png`) are left to it, as before.
- Saved sessions load with no size limit by default. Before, a session over 50,000 messages or 100 MB of `session.json` threw `SessionLoadError`. To keep a limit, set `persist: { dir, loadLimits: { maxMessages: 50_000, maxBytes: 100 * 1024 * 1024 } }` (workers use their parent's), or pass the same limits to `loadSessionDir` and `loadSessionFile`. `maxMessages` now also counts the messages in the journal. Before, only those in `session.json` counted.
- New: `beforeRequest` may return `{ history }` to replace the saved conversation (it is saved at once and kept for later turns and runs), and `beforeRequest` and `onYield` get `ctx.inputTokens` (the last request's input) and `ctx.contextWindow`. With the saved sessions' new unlimited default, this is how you keep a long conversation within the model's window, for example by compacting at 80%. See [Tools](guides/tools.md#hooks).
- A new `Agent` opened on a saved session now continues it, also when its last run ended normally: with `persist: { dir }` and the same `sessionId`, or the same `persist: { file }`, its history, run marks, spending and worker traces load when the agent is created, and its next run carries on from there. Before, only a session that a crash cut off was loaded. A finished one started empty, and the agent's first save replaced the saved conversation. To start over, use another `sessionId` (or file), or call `reset()`. A cut-off run is still continued by itself, in folder mode, as before.

## Upgrading to 0.9.5

0.9.5 makes every provider failure visible. A reply or a stream that failed no longer comes back as an empty answer: it throws, with the provider's own message, and a temporary failure (a timeout, or a rate limit or overload reported inside a reply) is retried. Streams also keep what they used to drop: tool-call arguments sent as an object, parallel calls without an index, thinking summaries, text that only OpenAI's final event still had, and deltas after the first megabyte. Nothing was removed. Four changes make code see an error where it used to get an answer, or another error than before: an OpenAI reply that carries an error, a whole JSON reply to a stream request, a Google stream cut inside a tool call, and a request timeout, which is now a `TimeoutError` instead of an `AbortError`. If you use a model behind a proxy, catch errors from Google streams, or catch timeouts, read the list below.

**Behavior that changed**

- On OpenAI, a reply that carries an `error` now fails with a `ProviderError` that has the provider's message and code, also when it came with HTTP 200 (some proxies do that) and in the last event of a stream. Before, the run ended with an empty answer (`text: ""`, `finishReason: "stop"`), as if it had worked. Like other OpenAI errors, it is retried when its code is `server_error` or `rate_limit_exceeded`. An `error` that holds nothing (`null`, `""` or `{}`) next to a real answer is still ignored.
- A stream request answered with one whole JSON reply instead of a stream is now read as `run()` reads it, on every provider. An error in it fails the stream with the same `ProviderError` as `run()`, and a temporary one is retried before the stream starts. A real answer gives its text, thinking and tool calls (the text arrives as one `text_delta`). Before, the stream ended with an empty answer. On OpenRouter this also covers `run()`, which streams.
- A stream that ends with no answer and no end event now fails as a retryable `incomplete_stream` whatever its content type. Before, it passed as an empty answer when the body was not labelled as a stream or as text.
- On Google, a stream that stops before `interaction.completed` while a tool call is still being written now fails as a retryable `incomplete_stream`. Before, it returned the cut call as a success (Google checked only for an empty stream, and took the usage sent after each step for the end). A cut stream no longer saves the chain: the next turn sends the full history. A call cut off by the output limit is saved with `{}` as its arguments, so the SDK's internal marker is never sent back to Google.
- On OpenAI-compatible services and OpenRouter, a tool call whose arguments come as an object instead of JSON text now runs with those arguments, on `run()` and `stream()`. Before, it ran with none (`{}`), so a tool with only optional fields did nothing useful; with a required field, the model got a validation error.
- A provider request that outlives its time limit now fails with a retryable `TimeoutError` (`code: "timeout"`) and is retried by `retry`. Before, it was an `AbortError`, as if you had cancelled it: it was never retried, a run treated it as an interruption, and on a stream the first timed-out attempt stopped the whole stream. This shows where the agent's own timer does not fire first: Gemini 4 long answers, OpenRouter's `run()`, and generators called directly. If you caught `AbortError` to spot a timeout, catch `TimeoutError`. On Gemini 4 long answers, a status check that times out no longer cancels the job at Google.
- An error a provider reports inside a reply or a stream (HTTP 200) is now retryable when its code is a status number or names a temporary failure: Google's `gateway_timeout`, `UNAVAILABLE`, `RESOURCE_EXHAUSTED` or `INTERNAL`, an OpenAI-compatible `overloaded` or `429`, and so on. `finish_reason: "error"` on OpenRouter and OpenAI-compatible services is a retryable 502 too (in a whole reply it used to give the answer with `finishReason: "error"`). Before, all of these failed for good. OpenAI's own codes keep their statuses, and OpenRouter's `error_type` still wins over the name in `code`.
- More thinking text arrives as `thinking` and `thinking_delta`: OpenRouter summary blocks (`reasoning.summary`, how OpenAI models send it), a `reasoning` field next to an empty or encrypted-only `reasoning_details` list, and `reasoning_content` on `run()` with OpenAI-compatible services (DeepSeek, vLLM, Qwen). Before, all three were dropped. A stream now sends one `thinking_delta` per chunk rather than one per block.
- On OpenAI-compatible services and OpenRouter, parallel streamed tool calls whose pieces carry no `index` now stay separate calls when their ids differ. Before, they were merged into one call with joined arguments, which never ran.
- On OpenAI streams, the final `response.completed` now fills what the stream lost: text from an unreadable delta frame (the missing end arrives as one more `text_delta`), and a function call whose `output_item.added` never arrived (it runs like the others). Before, that text was missing from the answer and that call was dropped.
- A long answer keeps streaming after its first million characters. The 1 MB limit per event now measures only the event's new text; before, it also counted the answer so far (`partialText`, `partialThinking`), so every later delta was dropped (`stream_event_oversize`) once an answer passed it. The final result was always complete.
- A Server-Sent Events frame that has an `event:` name but no data no longer gives its name to the next frame: every blank line resets the name and the id, as the SSE standard says. Only the Google adapter reads that name, and Google's frames also name themselves in `event_type`, so no Google reply was read wrongly.

## Upgrading to 0.9.4

0.9.4 closes safety gaps. Keys, addresses and headers stay with the provider they were written for. Local files and media URLs obey their guards. A crash, a cut stream, parallel calls of one worker and several sessions on one agent no longer mix up results. Pictures count toward the spending caps. Nothing was removed. If you rely on one key for several providers, steer prompts across sessions, or download media on a network where only a proxy resolves names, read the list below.

**Behavior that changed**

- `Agent.fromConfig` keeps the `apiKey`, `baseUrl` and `headers` of `base` only when the new model names the same provider as `base.model` (`gemini/` and `google/` count as one). This now covers the top-level ones too, not only a key inside a model helper. For another provider, or a model written without a provider, they are dropped and the key comes from that provider's environment variable. Before, the top-level key, address and headers went to the new provider. If an edited agent may switch providers, set each provider's key in its environment variable.
- A worker gets the parent's `apiKey`, `baseUrl` and `headers` only when both models name the same provider. A model object (`{ provider, id }`) now counts by its `provider`: before, `{ provider: "openrouter", id: "openai/gpt-5.5" }` counted as OpenAI and got an OpenAI parent's key. When either model is written without a provider, the worker now gets none of them. A dynamic worker on another provider no longer gets the parent's `headers`. Give such a worker its provider's key in the environment.
- A per-call `env` now reads the same key names, in the same order, as `process.env`. A custom provider whose prefix starts with `google` (such as `googleproxy/`) no longer gets `GEMINI_API_KEY` or `GOOGLE_API_KEY` from it; set `<PREFIX>_API_KEY`. With several Google names in it, `GEMINI_API_KEY` now wins, as in `process.env` (it was `GOOGLE_API_KEY`), and `GOOGLE_GENAI_API_KEY` is read too. With both OpenAI names in it, `OPENAI_BASE_API_KEY` now wins, as in `process.env`.
- A custom service's `<PREFIX>_BASE_API_KEY` is now read from `process.env` too, after `<PREFIX>_API_KEY`, as the reference said. Before, only a per-call `env` was read for it.
- With `fileAccess.roots` set, a local path in media a tool returns with `toolContent` must be inside the roots too. Before, the executor read it from anywhere on disk, so a tool that took a path from the model could show the model any file. A path outside the roots now makes that call an error result (the model sees a `SecurityPolicyError` message) and the run goes on. Read such a file yourself and return its bytes, or add its folder to the roots.
- A media URL that the SDK downloads itself is refused (`RemoteFetchError`, a `SecurityPolicyError`) when the address of its host cannot be looked up. Before, the check let it through and `fetch` resolved the name unchecked. This matters on a network where only a proxy resolves names: read such a file yourself and pass the bytes, a data URL or base64. An IPv6 address of the form `::ffff:0:a.b.c.d` (IPv4-translated) now counts by the IPv4 address in it, like the other forms.
- A media URL that the SDK downloads itself now goes through the `fetch` of the agent or the call (it used the global `fetch`) and stops when the run is aborted or interrupted (it kept downloading, up to 512 MB). `normalizeMediaInput` takes the same as an optional third argument, `{ signal, fetch }`.
- With `resume: "explicit"`, a new `run()` after a crash (instead of `resume()`) gives the model the saved result of every tool call that finished before the crash. Before, every open call was answered "interrupted", so the model could repeat work that was already done.
- A streamed tool call whose arguments were cut off (for example at `maxOutputTokens`) after the provider opened it with `{}` (Google, and OpenAI when it sends `{}`) is now a cut-off call that never runs. Before, it ran with empty arguments, so a tool whose fields are all optional ran with nothing.
- Each call of a fixed sub-agent now gets its own session id (`<parent>-sub-<name>-<random>`), so two calls in one model turn no longer share one. On Google the copies used to continue each other's conversation, and the first to finish cleared the other's. If you matched the old id `<parent>-sub-<name>` in your telemetry, match the prefix.
- A busy agent no longer steers a prompt for another session into the running conversation. `run()` and `stream()` with a different `sessionId` now wait for their own run (also with `midSession.whenBusy: "steer"` or `enqueue: "steer"`), and `steer()` for another session throws a `ValidationError`. Before, user B's text went into user A's conversation and B got A's answer.
- The spending of an `imageTool` now belongs to the agent that runs it. It counts toward `usageLimit` and `budget`: once a cap is reached, the next picture is refused and the run ends with `BudgetExceededError`. Before, pictures were listed in `usageReport()` but no cap saw them. It is also saved with the session (in `fixedUsage`, as a node with `role: "image"`) and comes back after a restart. One tool object given to two agents no longer adds their pictures together. `maxImages` still counts per tool object in one process.
- After a restart, the starting point of `usageLimit` now includes what the copies of fixed workers spent. Before, it counted only the agent and its `agent.workers` workers.
- `Agent.fromConfig` also finds a tool by the name the model sees (the tool's `name`), not only by its key in `base.tools`.

## Upgrading to 0.9.3

0.9.3 changes no API and no behavior. No change is needed.

- The package no longer ships the folder `examples/prompts/` (three example prompt files that only the examples read). Copy them from 0.9.2 if you used them.
- A 401 from Google now names the `base_urls.google` setting. It used to name `GOOGLE_BASE_URL`, an environment variable removed in 0.7.0.
- The [reference](reference.md#stream-events) now lists only the stream events the SDK sends. `text_start`, `text_end`, `thinking_start`, `thinking_end`, `tool_call_start`, `tool_call_delta` and the `schemaVersion` field stay in the types as reserved names. They were never sent.

## Upgrading to 0.9.2

0.9.2 adds one thing and changes nothing that worked. No change is needed.

**New**

- A fixed sub-agent can be written as data in `subagents: [...]`: `{ name, description, instructions, model?, tools? }` (the type is `SubAgentSpec`). The SDK builds the `Agent`. Without `model` it runs on the worker model (`dynamicSubagents.model`, else `sub_agent_model` from `setModels` or `setSubAgentModel`), as the removed `SubAgent` class did. A plain `new Agent(...)` without `model` still uses the main model. See [Sub-agents](guides/workers.md#fixed-workers).

## Upgrading to 0.9.1

0.9.1 closes a gap in how the SDK downloads media links. If you pass public links, bytes, data URLs, base64 or local paths, you need no change.

**Behavior that changed**

- A media URL that the SDK downloads itself must now point to a public host. `localhost`, `127.x`, `10.x`, `172.16.x` to `172.31.x`, `192.168.x`, `169.254.x` (cloud metadata), `100.64.x` to `100.127.x`, `.local` and `.internal` names, a name that DNS resolves to one of them and a redirect to one all throw `SecurityPolicyError` (a `RemoteFetchError`). Before, they were downloaded. To use such a file, read it yourself and pass a `Uint8Array`, a data URL or base64. A link that a provider fetches itself (for example an image URL sent to OpenAI) was never downloaded by the SDK and is unchanged.
- The check now sees an IPv4 address inside an IPv6 one (`[::ffff:127.0.0.1]`, `[::127.0.0.1]`, NAT64) and treats an IPv6 address it cannot read as private.
- A browser runtime is not checked, because its requests start on the user's own machine.

## Upgrading to 0.9.0

0.9.0 removes the old worker class, makes the public API smaller and makes a few failures louder. If you use nothing listed here, you need no change.

**Removed**

- The `SubAgent` class, `SubAgentConfig`, `agentFromEnv()`, `Agent.fromEnv()`, `.asTool()` and `.toTool()`. A fixed worker is a plain `Agent`. See the first table below.
- 92 names that were exported but are internal: session plumbing, provider classes and tables, schema and signature helpers, wire-level provider types and inner types. See [Names that are no longer exported](#names-that-are-no-longer-exported).
- The callback `globalThis.__agentAccelAnomaly`. Warnings go to `telemetryBus`.

**Behavior that changed**

- `saveSessionDir` and `saveSessionFile` throw when they cannot write. An agent with `persist` still reports a failed save to `persist.onPersistError`, which now also works with `persist: { file }`.
- A tool named `__proto__` is refused. The name a model asks for is looked up among your own tools only, so a call to `constructor` is an unknown tool.
- A provider that answers HTTP 200 with something that is not a reply (an empty object, a list, no `choices`) now fails as a retryable 502 `ProviderError`, not as an empty answer.
- A provider reply over its size cap is refused with a `ProviderError` that is not retried: 64 MB for chat, 256 MB for pictures, vectors and decisions, 1 MB for an error body and 512 MB for a downloaded video.
- `agent.usageReport()` lists the workers that a fixed worker started, so its total matches the response. The session saves the spending of fixed workers as `fixedUsage`, so it survives a restart.
- The `User-Agent` header names the SDK's own version, not the version of the app that runs it.

## Options and APIs

| Was | Now | Since |
|---|---|---|
| `stop`, `seed` agent options | Removed. Do not pass them. | 0.6.0 |
| `temperature`, `topP`, `sampling` | Removed on every provider. | earlier |
| `allowedModels` | `setModels(list)`. See [Allowed models](guides/allowed-models.md). | 0.7.0 |
| `configure()` and the settings env vars | `setConfigs({ values })`. See [Settings](guides/settings.md). | 0.7.0 |
| Tool `retry`, `tags`, `output` | Removed. They were stored and never used. | 0.7.0 |
| `needsApproval` | Ask inside `execute` and refuse with `ctx.stop(reason)`, or use the `beforeTool` hook. | earlier |
| `dynamicSubagents.timeout`, `modelMaySetTimeout` | `dynamicSubagents.workerTimeoutMs` and the action's own `timeoutMs`. | 0.5.5 |
| Event `scheduled_action.killed` | `scheduled_action.deleted` | 0.5.5 |
| The `SubAgent` class, `SubAgentConfig`, `agentFromEnv()`, `Agent.fromEnv()`, `.asTool()` and `.toTool()` | Removed. A fixed worker is a plain `new Agent({ name, model, instructions })` in `subagents: [...]`, or `agentToTool({ name, agent })`. For `agentFromEnv()` and `Agent.fromEnv()`, leave out `model`: an `Agent` without one uses the saved choice, then the list default (see [Allowed models](guides/allowed-models.md)). `fromEnv` also fell back to the saved worker model when nothing else was set, so name the model in that case. Name the model of every worker: the old class used the saved worker model when you named none, but a plain `Agent` looks for the saved main model first. From 0.9.2 an entry written as data, `{ name, description, instructions }`, uses the saved worker model when it names none. See [Sub-agents](guides/workers.md#fixed-workers). | 0.9.0 |
| `hooks` (a placeholder that only warned) | A working option: `beforeTool`, `afterTool`, `beforeRequest`, `onYield`. An unknown hook name throws a `ConfigError`. | 0.8.9 |
| `thinkingLevel`, `subagentModel`, `midSession.mode`, tool `maxTries` and `redact`, `ModelProvider.Custom` and `Generic` | `thinking`, `dynamicSubagents.model`, `midSession.whenBusy`, `maxAttempts`, `redactError`, `ModelProvider.OpenAICompatible`. | 1.0.0 |

## Names that are no longer exported

These were internal helpers that happened to be exported. They are still in the source, but they are not part of the public API.

| Name | Use instead | Since |
|---|---|---|
| `buildSessionData`, `serializeSession`, `deserializeSession`, `inspectSessionPayload`, `SessionAgentLike`, `SessionPayloadStatus` | `agent.exportSession()` and `agent.importSession()`, or `saveSessionFile` and `loadSessionFile`. | 0.9.0 |
| `extractMediaToDir`, `resolveMediaPaths` | `saveSessionDir` and `loadSessionDir` move the media for you. | 0.9.0 |
| `computeSessionTurnCost` | `agent.usageReport()`, or `res.usage.cost` for one run. | 0.9.0 |
| `writeFileAtomic` | Nothing. It was the SDK's own crash-safe writer: write a temp file, then rename it. | 0.9.0 |
| The provider classes `GoogleInteractionsProvider`, `OpenAIResponsesProvider`, `AnthropicMessagesProvider`, `OpenRouterChatCompletionsProvider`, `OpenAICompatibleChatProvider`, the tables `GOOGLE_MODELS`, `OPENAI_MODELS`, `ANTHROPIC_MODELS`, `OPENROUTER_MODELS`, and `createOpenAICompatibleProvider`, `createCustomProvider`, `CustomProvider`, `CustomProviderOptions` | Use an `Agent`. `getProvider(id)` and `ensureCustomProvider(prefix, { baseUrl })` still give you a provider. | 0.9.0 |
| `zodToJsonSchema`, `cleanJsonSchema`, `toStandardToolDeclarations`, `StandardToolDeclaration`, `stripSchemaForGoogle`, `assertValidToolName`, `TOOL_NAME_PATTERN` | `tool({ input })` converts and checks the schema and the name for you. | 0.9.0 |
| `isValidThoughtSignature`, `retainThoughtSignature`, `extractGoogleThoughtSignature`, `clearInteractionChains` | Nothing. The SDK keeps thought signatures and Google chains itself. | 0.9.0 |
| `clampCacheKey`, `resolveEffectiveThinking`, `CACHE_OPTIONS` | Nothing. Set `cache` and `thinking` on the agent or on a run. | 0.9.0 |
| `toConciseProviderError`, `assertModalitiesSupported` | Nothing. Errors already reach you as one-line typed errors, and unsupported input fails before the network. | 0.9.0 |
| `getAttribution` | Keep the values you gave to `setAttribution`. | 0.9.0 |
| `buildSessionHeaders` | Nothing. Agents send their session headers themselves. | 0.9.0 |
| `createTrackingId`, `createChildSessionId`, `createFixedChildSessionId`, `isSessionDescendant` | The `trackingId`, `sessionId` and `parentSessionId` in a worker's result metadata. | 0.9.0 |
| `getCacheDir`, `getCacheFilePath`, `getCatalogTTL`, `isValidCatalogPayload`, `DEFAULT_CATALOG_TTL_MS`, `CATALOG_PROVIDERS` | `getCatalogStatus()` (cache path, age and TTL) and the `catalog_cache_dir` setting. | 0.9.0 |
| `formatSessionBanner`, `formatSessionTokens`, `formatSessionCost`, `getSessionContextWindow` | Copy the small helpers from `examples/_shared.ts`. `SessionTelemetry.formatBar()` stays. | 0.9.0 |
| `ProviderRequestOptions`, `ProviderGenerateResult`, `ProviderSteps` | Nothing. They are what an adapter receives and returns, and you cannot plug in your own. Set options on the agent or the run, and read an `AgentResponse`. | 0.9.0 |
| `PersistedSubAgentTrace`, `SessionRunMark`, `SessionRunEnd`, `SessionPending`, `SessionPendingPrompt`, `SessionToolRecord` | Read them off `PersistedAgentSession`, for example `NonNullable<PersistedAgentSession["runs"]>[number]`. | 0.9.0 |
| `NoulQuestion`, `ChoiceQuestion`, `ScoreQuestion`, `NoulAnswer`, `ChoiceAnswer`, `ScoreAnswer`, `RefusalAnswer`, `ResolvedDecisionQuestion` | `DecisionQuestion` and `DecisionAnswer`, narrowed on `type`: `Extract<DecisionAnswer, { type: "choice" }>`. | 0.9.0 |
| `ImageTokenPrices`, `ImageSizeRules`, `VideoTokenPrices`, `VideoClipReferences`, `VideoFrameRole`, `EmbeddingPrices`, `EmbeddingInputKind`, `EmbeddingTaskStyle`, `DecisionPrices`, `DecisionInputKind` | Read them off the model-info type that holds them, for example `ImageModelInfo["prices"]` or `DecisionModelInfo["prices"]`. | 0.9.0 |
| `ProviderImageRequest`, `ProviderImageResult`, `ProviderEmbeddingRequest`, `ProviderEmbeddingResult`, `ProviderDecisionRequest`, `ProviderDecisionAnswer`, `ProviderDecisionResult`, `ProviderVideoRequest`, `ProviderVideoResult`, `ProviderVideoResumeRequest` | `ImageOptions`, `EmbeddingOptions`, `DecisionOptions` and `VideoOptions` for what you pass in, and `ImageResult`, `EmbeddingResult`, `DecisionResult` and `VideoResult` for what comes back. | 0.9.0 |

## Providers and models

- The OpenRouter Responses transport is gone. OpenRouter uses Chat Completions.
- Gemini 1.x and 2.x are rejected. The minimum is Gemini 3.

## Environment variables

The environment holds API keys and nothing else. The older variables are no longer read:

| Was | Now |
|---|---|
| `MODEL`, `MODEL_NAME`, `SUB_AGENT_MODEL` | `setModels({ default: { model, sub_agent_model }, providers })`. The user's choice: `setModel(id)` and `setSubAgentModel(id)`. |
| `GOOGLE_BASE_URL`, `OPENAI_BASE_URL`, `OPENAI_API_BASE`, `OPENROUTER_BASE_URL`, `<PREFIX>_BASE_URL` | The `base_urls` setting: `{ google, openai, anthropic, openrouter, <prefix> }`. |
| `OPENROUTER_ORDER`, `_ONLY`, `_IGNORE`, `_ALLOW_FALLBACKS`, `_REQUIRE_PARAMETERS`, `_ZDR`, `_DATA_COLLECTION`, `_SORT`, `_PARALLEL_TOOL_CALLS`, `_REASONING_EXCLUDE`, `_USER` | The `openrouter` setting: `{ order, only, ignore, allow_fallbacks, require_parameters, zdr, data_collection, sort, parallel_tool_calls, reasoning_exclude, user }`. |
| `COMPAT_NO_STREAM_OPTIONS`, `COMPAT_NO_SESSION_HEADERS` | The `compat` setting: `{ no_stream_options, no_session_headers }`. |
| `AGENT_ACCEL_USAGE_LIMIT_USD` and `_TOKENS`, `AGENT_ACCEL_SCHEDULED_BUDGET_USD` and `_TOKENS` | The `usage_limit` and `scheduled_action_budget` settings: `{ max_cost_usd, max_total_tokens }`. |
| `configure({ concurrency })` | The `concurrency` setting: `{ max_requests, per_provider }`. |
| `AGENT_CATALOG_REFRESH=off`, `AGENT_CACHE_DIR`, `MODELS_DEV_SHA256` | The settings `catalog_refresh: "off"`, `catalog_cache_dir` and `models_dev_sha256`. |
| `AGENT_ACCEL_HOME` | `setHome(dir)`, or an Agent's `home`. Code only. |

## Scheduled action files

The on-disk format has its own changelog: [Scheduled action files](scheduled-action-files.md#compatibility-rules-and-changelog).
