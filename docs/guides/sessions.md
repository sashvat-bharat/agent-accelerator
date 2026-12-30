# Sessions

> Save a conversation, continue it later, and survive a crash.

## Save and continue

Turn on `persist` and the SDK saves the conversation after every step.

```ts
import { Agent, findLatestSessionDir, loadSessionDir } from "agent-accelerator";

const agent = new Agent({
  model: "google/gemini-4-hydrogen",
  persist: { dir: "sessions" }, // saves sessions/<sessionId>/
});

// Continue where you left off:
const latest = findLatestSessionDir("sessions");
const saved = latest ? loadSessionDir(latest) : null;
if (saved) agent.importSession(saved.session);

const res = await agent.run("Continue our conversation.");
console.log(res.text);
```

With the same `sessionId`, a new agent continues the saved conversation by itself: its history, run marks, spending and worker traces load when it is created, and the next run carries on from there. Call `reset()` to start over, or use another `sessionId`. `reset()` saves the empty conversation at once, cancels its running sub-agents and drops their results. It throws while a run of this conversation is active, and `importSession()` throws while any run is active. The example above finds the latest session when you do not know its id.

Use one `sessionId` per conversation. A session folder holds `session.json` (the snapshot), `journal.ndjson` (one line per step), a `media/` folder for images and audio (named after a hash of their bytes), and a `subagents/` folder with one `<name>-<trackingId>.json` file per sub-agent trace so `session.json` stays clean.

`importSession` moves the agent to the saved session. It lets go of the session it had: its folder lock, and its folder too when nothing was saved there yet (like the random session id above). It loads that session's workers. A session from `loadSessionDir` also brings what it still had to do: the saved results of a cut-off run's finished tool calls, and the prompts that were waiting. `resume()` then continues it without repeating work.

## Where it is saved

| `persist` | What it writes |
|---|---|
| `{ dir }` | `<dir>/<sessionId>/session.json` and `journal.ndjson`, plus `media/` files and `subagents/<name>-<trackingId>.json` trace files. The snapshot includes the agent's own spending as `usage`, and the spending of its fixed workers as `fixedUsage`. The journal gets one appended line per step and is folded into the snapshot after 500 lines or 4 MB, or when the history changes another way. Each fold deletes the `media/` files that nothing saved names any more (after a `reset()`, a rollback, an import or an edit), once the new snapshot is in place. |
| `{ file }` | One JSON file, rewritten at each step. Media is inlined as data URLs. No journal. A new agent with the same file continues the conversation in it. |
| `{}` | The same as `{ dir }`, with `dir` set to `<home>/sessions`. |

Other `persist` keys: `onPersistError(error)` is called when a save fails, and `allowStateless: true` also saves a `stateless` agent. Saves are batched and never fail a turn.

## The home folder

Everything the SDK stores is in one folder, `.agent-accel/` by default. Nothing is scattered across your project.

| Subfolder | Holds |
|---|---|
| `sessions/` | Saved conversations. With `telemetry: { persist: true }`, each session folder also gets its own `telemetry.ndjson`. |
| `scheduled/` | Scheduled actions and their results. |
| `telemetry/` | A daily event log for events that belong to no saved session. Only with `telemetry: { persist: true }`. |
| `catalog/` | The model catalog cache. |

Move it with `setHome(dir)` (call it once, before you create agents) or with a per-agent `home`. There is no environment variable for it. Paths you pass yourself, like `persist: { dir }` and `saveSessionFile`, are used as given.

## Survive a crash

With `persist: { dir }` and the same `sessionId` after a restart, an agent notices a run that was cut off, or prompts that were still waiting, and carries on by itself.

This covers the Agent's own `sessionId`. A run you start with another `sessionId` lives in memory only: its history and its waiting prompts are not saved, so they are gone after a restart.

```ts
import { Agent } from "agent-accelerator";

const agent = new Agent({
  model: "google/gemini-4-hydrogen",
  persist: { dir: "sessions" },
  sessionId: "support-chat", // the same id after the restart
  // resume: "automatic" is the default
});
// The cut-off run is already continuing. A run() you call now waits behind it.
```

- The conversation is loaded and the model continues from where it stopped.
- A tool call that already finished is never run again. Its result was saved when it finished. Only calls with no saved result run now, such as the email that was still being sent. See [Tools](tools.md#after-a-crash).
- Sub-agent usage of a call that finished before the crash is not counted twice.
- **Tool timing and sub-agent timing trees:** `res.timing` (`RunTimingTrace`), `AgentTurnEvent.timing` (`TurnTimingTrace`), `ToolResultRecord.timing` (`ToolCallTimingTrace`), and `agent.timings()` record monotonic durations for setup, hooks, semaphore/concurrency waits, first-byte, thinking, output generation, tool attempts (`backgroundTaskId`), and sub-agents (`SubagentTimingRef`). `res.timing.work` (`WorkTimingTrace`) adds the whole time of the task over all its runs (see [Usage and cost](usage-and-cost.md#worked-for-the-whole-time-of-a-task)).
- **Crash-resilient background workers:** Wake-enabled `"running"` dynamic and fixed workers in `<sessionId>/background/<taskId>.json` automatically resume in the background after a crash (`resume: "automatic"`, or via `await agent.resume()` in explicit mode), and `"completed"`/`"failed"` undelivered tasks are queued for immediate delivery/wake on restart (`BackgroundTaskStore`). [Background tool](tools.md#background-tools) calls are saved there too (`kind: "tool"`).
- Prompts that were waiting run afterwards. Steers go first, in order.
- A resume that fails is reported on the bus (`agent.resume_failed`). It does not throw from the constructor.
- It needs `persist: { dir }`, not `{ file }`. If a saved session is over the load limits you set (`persist.loadLimits`), the constructor throws `SessionLoadError` instead of overwriting it. `fileAccess.roots`, if you set it, never refuses the pictures in the session's own `media/` folder. Other local paths in the session must still be inside the roots. You can move or copy a session folder: its pictures are saved as relative `media/…` references.

To decide yourself, set `resume: "explicit"`. The state loads and nothing runs. `agent.interrupted()` lists what `resume()` would continue, in that order: the cut-off runs (`runId`, `startedAt`, `prompt`, `pendingToolCalls`), then the prompts that were waiting (`waiting: true`, with an empty `runId` and `startedAt: 0`, since they never started). `await agent.resume()` continues them all. It resolves to the cut-off run's response, or `undefined` when nothing was cut off. The waiting prompts run only after `resume()`, and `pendingCount` counts them until then. `clearQueue()` drops them. A new `run()` closes the old run as `abandoned`, but the waiting prompts keep waiting for `resume()`. The tool calls it left open are answered first: a call that finished gets its saved result, so the model knows it ran, and the others get an "interrupted" error. Nothing runs again.

## One process per session

An agent that saves a session takes a lock, `<session folder>/.lock`, with the process id, host and start time. While the process holds it, it refreshes the lock file's modification time every 10 seconds: the heartbeat.

- A second process that opens the same session fails at once with a `ConfigError` that names the owner.
- Different sessions in the same home do not interfere.
- The lock is shared by all agents in one process. It is held until the process exits, or until the last agent of the process that uses the folder closes (`close()`) or moves to another session with `importSession`. A lock left by a process that was killed is taken over, and leftover temp files in the folder are removed.
- A lock whose heartbeat stopped more than 120 seconds ago is taken over from any machine. That covers a process that hung or was frozen, and a folder moved or copied to another machine after a crash. The error for a lock still in use says how long until it would be taken over.
- Everything else in a home is safe to share: scheduled actions use one folder and a short lock per action, telemetry is appended one line at a time, and the model catalog is written atomically.
- Local disks only. Other processes may read the files, but must not write session files.

## What is saved

- Each run's start is recorded in `runs` (run id, index of its user message, time), so turns can be counted later.
- Prompts still waiting in the steer inbox or the queue are saved in `pending`, in the journal only. Media in them becomes a file under `media/`. `loadSessionDir(dir).session.pending` shows what was waiting when the process stopped, with media paths inside the session folder, as in the messages.
- Each tool call writes `tool-logs/<n>-<tool>.ndjson` next to the session. The session itself keeps only a `logFile` reference on the result. See [Tools](tools.md).
- Each background sub-agent run writes `<sessionId>/background/<taskId>.json` (`BackgroundTaskStore`) with durable status, the worker's last run before it (`priorRunId`), mid-run `steers`, result/error payload, and worker `RunTimingTrace`. Worker conversations live under `<sessionId>/workers/<workerSessionId>/`.
- Per-turn timings append to `journal.ndjson` (`{ t: "timing", id, turn }`) and fold into `runs[].timing` in `session.json` so `agent.timings()` retains completed turns and settled sub-agent durations even after a crash. When a task's clock ends later, the final `work` of the runs before it is a `{ t: "work", id, w }` line; after a restart an open task goes on if a cut-off run, a waiting prompt or a background sub-agent can continue it.
- Sub-agent traces are saved too.
- The spending of fixed workers (`subagents: [...]`) and of the workers their copies started is saved as `fixedUsage`. The journal gets a line for it only when it changes. Each entry lists the runs already added to it, so a run that ends again after a crash is not added twice. A fixed worker that started 1,000 workers adds about 350 KB to that line.
- Google turns keep their raw output steps, so a resumed session replays them exactly, with thought signatures and the cache prefix intact.

Saves are durable: a temp file, `fsync` of the file and the folder, the last good version kept as `session.json.bak`, and an atomic rename. A crash or power cut never leaves a half-written file. A damaged `session.json` loads from its `.bak`.

Loading checks the shape of the messages. A corrupt file is renamed `*.corrupt-<time>`. There is no size limit by default: a conversation can grow as long as you let it. To refuse bigger ones, set `persist: { dir, loadLimits: { maxMessages, maxBytes } }`: `maxMessages` counts every loaded message, the journal's included, and `maxBytes` is the size of `session.json`. Workers use their parent's limits. A valid session over them throws `SessionLoadError` and is never touched. `loadSessionDir` and `loadSessionFile` take the same limits as a second argument. A session saved by any `1.x` release loads in every later one ([Versioning](../versioning.md)). Importing a session that points at local files warns with `session.local_media_paths` unless you set `fileAccess.roots`.

## Functions

| Function | Does |
|---|---|
| `findLatestSessionDir(root)` | Finds the most recently changed session folder. |
| `loadSessionDir(dir)` | Reads a session folder. Returns `{ session, ... }` or `null`. |
| `saveSessionDir(root, agent, telemetry?)` | Saves a session into the folder layout. Throws when it cannot write. |
| `loadSessionFile(file)`, `saveSessionFile(file, agent, telemetry?)` | The same, for one JSON file. `saveSessionFile` throws when it cannot write. |
| `sessionDirFor(root, sessionId)` | The folder path for a session id. Refuses `../`. |
| `agent.exportSession()`, `agent.importSession(saved)` | The snapshot of an agent, and restoring it. |

The two save functions throw when the file cannot be written, so a failed save is never silent. An agent that saves by itself (`persist`) catches that for you and calls `persist.onPersistError`. `saveSessionDir` writes in a crash-safe order: media files first (a file that has not changed is left alone), then the new `session.json`, then it removes media that the new snapshot no longer uses. A media file that cannot be written stays inside `session.json`, and a `session.media_write_failed` warning goes to the telemetry bus.

A `sessionId` you pass must match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`. Otherwise saving to a folder throws `ValidationError`. Generated ids are shortened to 64 characters.

## Tips

- Resume a finished chat with `findLatestSessionDir`, then `loadSessionDir`, then `agent.importSession(saved.session)`.
- Set `fileAccess.roots` before you import sessions you did not create.
- With `persist: { dir }` each step costs one appended line, so long sessions stay fast.
