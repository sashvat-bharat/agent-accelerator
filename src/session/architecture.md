# src/session/

Saving a conversation, its spending and its tool logs.

| File          | What it is                                                                                                                                                                                                                                                                                                                                                                   |
| :------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store.ts`    | Snapshot format (`session.json`, one line per field and per turn), load validation, `SessionTelemetry` (turn cost through `priceUsage`, so unknown stays `undefined` and is counted in `totals.unpricedTurns`; an unknown model's window is shown as unknown), media extraction, journal replay (`replayJournal`), and `priceUsage` (the one cost model, integer micro-USD). |
| `journal.ts`  | `SessionJournal`: after each step appends one fsynced line to `journal.ndjson`; writes a fresh snapshot (new `epoch`) when history changed any other way or the journal passed 500 lines / 4 MB.                                                                                                                                                                             |
| `usage.ts`    | Pure spending accounting: `UsageTotals`, `usageLine`, `buildUsageReport`, `foldOldNodes` (adds the oldest worker nodes into one so a long list stays bounded), `readFixedUsage` (reads a saved worker tree defensively: shape, length, depth 8, 20,000 nodes). No Agent import.                                                                                              |
| `tool-log.ts` | `ToolLogs`: one fsynced NDJSON file per tool call under `<session>/tool-logs/`.                                                                                                                                                                                                                                                                                              |

## Invariants

- Layout: `<home>/sessions/<id>/{session.json, journal.ndjson, telemetry.ndjson, media/, tool-logs/, workers/}`. `telemetry.ndjson` is written by `telemetry-file.ts` (opt-in), not by the session code; a folder holding only that file is not a session.
- A journal whose header epoch differs from the snapshot's is ignored on load.
- Journal record types: `base`, `msg`, `meta`, `run`, `end`, `tool`, `pending`, `usage`, `fixed` (the whole fixed-worker spending tree, written only when it changes; `fixedUsage` in the snapshot). Replay ignores unknown types, drops a torn last line, and stops at earlier damage with `session.journal_corrupt`.
- Media is content-addressed (`media/<kind>-h<hash>.<ext>`), written once, never deleted.
- Valid sessions over the load limits throw `SessionLoadError` and are never quarantined; only corrupt files are renamed `*.corrupt-<ts>`.
- Pricing: a provider-reported cost wins and is never rescaled; unknown pricing stays unknown, never $0; cache reads and writes are subsets of input.
- Never call `saveSessionDir` on a folder an Agent persists to.
- `saveSessionDir` (the explicit snapshot helper, not the journal) is crash-safe in this order: media files first (an unchanged file is not rewritten, a changed one is replaced atomically, no `.bak`), then the atomic `session.json` swap, then `removeOrphanMedia`. Nothing is deleted before the swap. A media file that cannot be written stays inline in the session with a `session.media_write_failed` warning.
- `saveSessionFile` and `saveSessionDir` throw when the file cannot be written; the Agent's own persistence catches that and calls `persist.onPersistError`. A failed save is never silent.
