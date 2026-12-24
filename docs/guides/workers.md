# Sub-agents

> Hand work to helper agents that work concurrently in the background, accept mid-run steering, and wake the main agent when finished.

A sub-agent is a helper agent that a parent hands a task to. While one runs, the SDK calls it a worker: that is the word in `agent.workers`, `WorkerLaunch`, and `WorkerReply`. Both fixed (`subagents: [...]`) and dynamic (`subagents` tool / `agent.workers`) workers run asynchronously in the background by default so the main agent remains free for continuous conversation with the user.

## How background sub-agents work

1. **Non-blocking start:** When the main agent calls a fixed worker tool or `subagents({ command: "spawn", ... })`, the SDK starts the worker in the background and immediately returns a launch message with the worker id and task id.
2. **Continuous user chat + mid-run steering:** The main agent replies to the user right away. While workers run, the user can keep chatting with the main agent or redirect running workers mid-turn (`steer`).
3. **Automatic delivery and idle wake-up:**
   - If the main agent is busy mid-turn when a worker settles, the SDK injects the result into its `steerInbox` for the next turn boundary. Results do not count toward `maxSteers`. If the run ends before taking one, it gets a wake turn of its own, or joins the next waiting prompt's run.
   - A result stays in the history even when the run it joined fails and `onFailure` rolls the run back. It is marked delivered only once the history holding it is saved, so a crash delivers it again instead of losing it.
   - If the main agent is idle, the SDK automatically coalesces completed deliveries and wakes it with `onWake` / `agent.onWake(...)`.
   - Call `await agent.waitForIdle()` to wait for active runs, background sub-agents, and automatic wake turns to finish.
   - A result only goes to the session that started the worker (the `sessionId` run option). The wake turn runs in that session and `info.sessionId` names it, so show the reply there. While another session's run is active the result waits for it to end. A named session lives in memory, so its pending results are dropped after a restart.
   - A worker belongs to the session that started it. In other sessions the model cannot list, message, steer or close it, and only the Agent's own session can copy `history` into a worker. A named session's worker traces are not saved in the session file. Your own code (`agent.workers`) still sees every worker.
4. **Prompt-cache preservation:** System prompts and tool lists never mutate per turn, earlier `tool_call` / `started in background` messages stay append-only, and Google Interactions `previous_interaction_id` chains stay intact.
5. **How long it took:** the run that writes the final answer is short, so `res.timing.durationMs` under it would hide the minutes the sub-agents worked. `res.timing.work.durationMs` is the whole time from the first prompt (see [Worked for](usage-and-cost.md#worked-for-the-whole-time-of-a-task)).

## Fixed workers

Define specialists once. Each one becomes a tool on the parent taking `{ task: string, id?: string }`. Write each as data (`name`, `description`, `instructions`), and the SDK builds the agent. Pass `id` to steer an already-running copy mid-turn.

```ts
import { Agent, setModels } from "agent-accelerator";

setModels({
  default: { model: "google/gemini-4-hydrogen", sub_agent_model: "google/gemini-4-hydrogen" },
  providers: { google: { models: ["gemini-4-hydrogen"] } },
});

const lead = new Agent({
  instructions: "Launch researcher and critic in the background, keep the user updated, and synthesize once they report back.",
  subagents: [
    { name: "researcher", description: "Finds sourced facts.", instructions: "Return findings with sources." },
    {
      name: "critic",
      description: "Finds weaknesses in a draft.",
      instructions: "List the top 3 problems.",
      model: "google/gemini-4-hydrogen", // optional: its own model (else the worker model)
    },
  ],
  onWake: (stream, info) => {
    console.log(`Wake from ${info.workerName} (${info.status})`);
    void stream.result().then((wakeRes) => console.log(wakeRes.text));
  },
});

const initial = await lead.run("Should we adopt SQLite for a small SaaS?");
console.log(initial.text); // Immediate acknowledgement while workers continue in background

// Chat freely while workers are running:
await lead.run("Keep the comparison focused on multi-region writes.");
await lead.waitForIdle();
```

- **The model.** A sub-agent that names no `model` runs on the worker model: `dynamicSubagents.model`, else the saved or default `sub_agent_model` (see [Allowed models](allowed-models.md)). It never falls back to the main model, so a cheap helper model is set once. With no worker model at all, the constructor throws a `ConfigError` that names the entry.
- **The keys.** `name`, `description` and `instructions` are required. `model` and `tools` are optional. Any other key throws a `ConfigError`, so a setting is never silently dropped. For anything else, build the `Agent` yourself (below).
- **What it takes from the parent.** Run limits, retry policy, hooks, `fetch`, `env`, `fileAccess`, `captureRaw`, compatible `cache` settings (`"implicit"` everywhere; explicit TTLs on matching providers), and the prompt overrides, so a helper is never less restricted than its parent. The parent's `apiKey` and `baseUrl` go only to a sub-agent whose model names the same provider (a model object counts by its `provider`). A model written without a provider gets neither, and a sub-agent written as data never gets the parent's `headers`.
- **Calls & persistence.** Each call runs in the background on its own copy of the sub-agent (`fork`) with its own child session id (`<parent>-sub-<name>-<random>`, persisted under `<parent session>/workers/<childSession>/` when the parent persists to a folder and tracked under `<parent session>/background/<taskId>.json`), so parallel calls run concurrently and survive restarts cleanly.

### Build the Agent yourself

When a sub-agent needs `thinking`, a `cache`, structured `output` or its own session settings, pass a plain `Agent`. There is no separate class. A plain `Agent` that names no model runs on the main model.

```ts
import { Agent } from "agent-accelerator";

const model = "google/gemini-4-hydrogen";

const researcher = new Agent({
  name: "researcher",
  description: "Finds sourced facts.",
  model,
  instructions: "Return findings with sources.",
});
const critic = new Agent({
  name: "critic",
  description: "Finds weaknesses in a draft.",
  model,
  thinking: "high",
  instructions: "List the top 3 problems.",
});

const lead = new Agent({
  model,
  instructions: "Delegate research, steer if priorities change, and synthesize when ready.",
  subagents: [researcher, critic], // or { name, description, agent }, or data as above
});
```

To choose the tool's name or description yourself, use `agentToTool`. `buildAgentTools([...])` does the same for a list.

```ts
import { Agent, agentToTool } from "agent-accelerator";

const researcher = new Agent({
  name: "researcher",
  model: "google/gemini-4-hydrogen",
  instructions: "Return findings with sources.",
});

const lead = new Agent({
  model: "google/gemini-4-hydrogen",
  tools: {
    research: agentToTool({ name: "research", description: "Finds sourced facts.", agent: researcher }),
  },
});
```

## Workers the model starts

The main agent starts workers while it runs, with one built-in tool called `subagents`. You fix the worker model, reasoning level, tool pool and limits. The model never picks them.

```ts
import { Agent, tool } from "agent-accelerator";
import { z } from "zod";

const recent_news = tool({
  description: "Recent headlines for a topic.",
  input: z.object({ topic: z.string() }),
  execute: async ({ topic }) => [`${topic}: headline 1`, `${topic}: headline 2`],
});

const lead = new Agent({
  model: "google/gemini-4-hydrogen",
  budget: { maxTotalSubagents: 8, maxCostUsd: 0.5 }, // per run, workers included
  dynamicSubagents: {
    model: "google/gemini-4-hydrogen",
    maxSpawn: 3, // workers open at once. No limit by default.
    thinking: "low",
    tools: { recent_news }, // the pool. The model grants a subset per worker.
  },
});

await lead.run("Compare three database engines using parallel research.");
await lead.waitForIdle();
for (const id of lead.listTrackedSubAgents()) console.log(id, lead.track(id)?.status);
```

**The tool.** The commands are `spawn` (`name`, `task`, and optionally `instructions`, `role`, `tools`, `history`), `message` (`id`, `task` for idle workers), `steer` (`id`, `task` to redirect a running worker mid-turn), `close` (`id`) and `list` (shows active/open workers and busy state). The manual is the tool's description, and the system prompt stays unchanged so the prompt cache stays warm.

**Results** settle asynchronously and deliver `[worker researcher-1a2b3c4d] replied:` and the worker's text, or `[worker ...] failed: <reason>`. A failed worker stays open. A bad request returns an `Error: ...` line immediately (`isError: true`). Usage, cost, and timing (`RunTimingTrace` / `SubagentTimingRef`) roll back into the parent automatically.

**Conversation.** Workers keep their conversation and have their own instructions and session. `history: N` starts a worker from a copy of the first N finished turns of the main conversation.

**Depth.** `maxDepth` caps how many levels of workers can exist below the agent.
- By default there is no cap. A worker can start workers that start workers.
- Set a whole number of 1 or more to limit it. `1` keeps workers flat.
- A worker that has levels left gets its own `subagents` tool. Its children get only tools that the worker itself was granted.
- Each level is saved inside the one above it, so a restart rebuilds the whole tree.
- A worker's task ends only after the workers it started have answered and it has read their answers, so the answer you get is its last one. This holds for dynamic workers, fixed sub-agents and `agentToTool`. Until then the worker counts as busy: `steer` reaches it, and cancelling it cancels the workers it started.

**Spending.** `workerBudget: { maxCostUsd?, maxTotalTokens? }` caps each worker's own run.
- A spawn or a message is one run. The usage of the worker's own workers counts toward it.
- Going over fails that call and delivers `[worker <id>] failed: Token budget exceeded…`. The worker stays open and the parent is left alone.
- Scheduled runs have their own cap, `scheduledActionBudget`.
- An unknown price counts as $0 toward `maxCostUsd`.

**Other limits.**
- `maxSpawn` caps the open dynamic workers at once (active fixed calls do not consume `maxSpawn`). Close one to open another.
- `budget.maxTotalSubagents` counts the sub-agents started in one piece of work, fixed ones included (see [Limits and retries](limits-and-retries.md#what-is-limited-by-default)). A spawn that was refused, or whose worker could not be made, does not count.
- Workers use the parent's key, `baseUrl` and `headers` only when both models name the same provider (`gemini/` and `google/` count as one, and a model object counts by its `provider`). A model written without a provider gets none of them. A model that is a `ModelProvider.*` result brings its own key, `baseUrl` and `thinking` to its workers, and one with a `baseUrl` of its own never gets the parent's key or `headers`. They inherit limits, retry, env, fetch, `googleTier`, `fileAccess`, `captureRaw` and `hooks`.
- Workers started with the `subagents` tool and `agent.workers` have no timeouts.
- A missing worker model throws `SubAgentModelError`. Set `dynamicSubagents.model`, or a default worker model with `setModels` and `setSubAgentModel`.

## Programmatic workers (`agent.workers`)

`agent.workers` lets your own code start a worker in the background, steer it mid-turn, await its reply (`wait` / `waitAll`), cancel it, message it again when idle, and close it.

```ts
import { Agent, tool } from "agent-accelerator";
import { z } from "zod";

const recent_news = tool({
  description: "Recent headlines for a topic.",
  input: z.object({ topic: z.string() }),
  execute: async ({ topic }) => [`${topic}: headline 1`],
});

const lead = new Agent({
  model: "google/gemini-4-hydrogen",
  persist: { dir: "sessions" }, // workers and <session>/background/ survive restarts
  dynamicSubagents: {
    model: "google/gemini-4-hydrogen",
    tools: { recent_news },
  },
});

const launch = await lead.workers.spawn({
  name: "Researcher",
  instructions: "You research databases and cite sources.", // the worker's OWN prompt
  task: "Compare SQLite and Postgres for a small SaaS.",
  tools: ["recent_news"], // a subset of dynamicSubagents.tools. Unknown names throw.
  history: 1, // optional: start from the parent's first finished turn
});
console.log(launch.id, launch.taskId, launch.status); // status: "running"

// Steer while running:
lead.workers.steer(launch.id, "Include replication lag caveats.");

// Explicitly wait for the settled WorkerReply when needed:
const reply = await lead.workers.wait(launch.id);
console.log(reply.text);

// Same worker, next task when idle:
const nextLaunch = await lead.workers.message(launch.id, "Now focus on write-heavy loads.");
const next = await lead.workers.wait(nextLaunch.id);
console.log(next.text);

console.log(lead.workers.list()); // open workers: { id, name, role?, tools, busy, activeTaskId? }
// It can no longer be messaged. Its session stays on disk.
lead.workers.close(launch.id);
```

With `persist: { dir }` on the parent, every worker is saved under `<parent session folder>/workers/<id>/` with its own journal, tool logs and `worker.json`, and every background run has a durable task record `<parent session folder>/background/<taskId>.json` (`BackgroundTaskStore`). After a crash or `SIGKILL`, wake-enabled background tasks resume automatically via `resume()` (`resume: "automatic"` by default) and undelivered `"completed"`/`"failed"` records deliver to the parent.

- `spawn` and `message` return `WorkerLaunch` (`{ id, taskId, name, status, text }`) immediately without blocking. Pass `{ wake: true }` to also auto-wake the parent upon settlement for programmatic calls, or wait directly with `await lead.workers.wait(id)` / `await lead.workers.waitAll()` / `await lead.waitForSubagents()`.
- `steer(id, text)` injects a redirect into an active worker's `steerInbox` at its next turn boundary and appends `{ text, at }` to `<session>/background/<taskId>.json`.
- `cancel(id, reason?)` aborts a running worker cleanly and marks its background task `"cancelled"`.
- A worker handles one active run at a time (use `steer` while busy, or `wait` before `message`).
- **Exactly once across a crash.** Pass `{ callId }`, the id of the calling tool call. A replayed `spawn` finds the worker it already started without running the task twice.
- A damaged `worker.json` is skipped with `worker.invalid`, and a damaged `background/<taskId>.json` falls back to `.bak` or quarantines with `session.background_corrupt`.

## Watch your workers

| Call | Gives you |
|---|---|
| `agent.track(id)` | A live snapshot with `status` and `steps`. |
| `agent.listTrackedSubAgents()` | The ids you can track. |
| `agent.subscribeToSubAgent(id, fn)` | Live updates. Returns a function that stops them. |
| `agent.onWake(fn)` | Subscribe to automatic idle wake-up streams `(stream, info)`. |
| `agent.waitForSubagents()` | Promise resolving once all active dynamic and fixed workers settle. |
| `agent.waitForIdle()` | Promise resolving once runs, queues, background workers, and wake turns finish. |
| `BackgroundTaskStore.forSession(dir, sessionId)` | Read durable `<session>/background/<taskId>.json` task states, steers, and timings. |

The stream events `subagent_delta` and `subagent_complete` carry the same information, with the `toolCallId` of the call that started the worker, so a UI can put each worker under its own call. Display ids look like `NAME-{32hex}`, one per run. Traces are kept up to 500 traces (the ones read or started last stay), 1 hour and 100 steps, and only the agent that started a worker can see its trace. `subscribeToSubAgent` takes either id, also before the worker starts.

## Tips

- Give each worker a distinct `name`, and keep tool pools small. Workers get only what you grant.
- Use a cheaper `dynamicSubagents.model` and `thinking: "low"`. Cap them with `maxSpawn` and `budget`.
- Do not delegate a trivial one-step task. Every worker is a full model run.
- Track workers with `track` and `onWake`, not by polling files.
