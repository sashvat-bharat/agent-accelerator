# Usage and cost

> See how many tokens a run used and what it cost, for one run or for a whole agent and its workers.

## One run

```ts
import { Agent, SessionTelemetry } from "agent-accelerator";

const agent = new Agent({ model: "google/gemini-4-hydrogen" });
const telemetry = new SessionTelemetry();

const res = await agent.run("Summarize the plot of Hamlet.");
const turnCost = telemetry.add(res.usage, `${res.provider}/${res.model}`); // undefined when unknown

console.log(telemetry.formatBar(res)); // tokens, cache hit rates, cost, context use
// { input, output, cacheRead, cacheWrite, reasoning, cost, unpricedTurns }
console.log(telemetry.totals, turnCost);
```

`SessionTelemetry` follows the same cost rule as `usageReport()`. `add()` returns the turn's cost, or `undefined` when it is unknown. Then `totals.unpricedTurns` counts the turn, and `totals.cost` (the known part) leaves it out. `formatBar()` shows `+ unknown` (or `cost unknown`) instead of `$0.00`, and `context unknown` for a model the catalog does not know, instead of guessing its window.

`res.usage` has these fields:

| Field | Meaning |
|---|---|
| `inputTokens` | Everything sent, including cache reads and writes. |
| `outputTokens` | Everything written, including thinking. |
| `totalTokens` | Input plus output. |
| `cachedTokens`, `cacheReadTokens`, `cacheWriteTokens` | Tokens served from, or written to, the prompt cache. |
| `thinkingTokens` | Tokens the model spent on reasoning. |
| `cost` | The cost, when it is known. |
| `inputDetails`, `outputDetails` | On Google and OpenRouter: audio, video or image tokens, when the provider reports them. They are parts of input and output. Audio input tokens are priced at the model's audio input rate when the catalog lists one (never billed twice). |

Cached tokens are always a part of input. Anthropic reports them outside its own `input_tokens`, and the SDK adds them back. Usage of workers is added to the parent's total.

## How cost is worked out

- If the provider reports a total cost (OpenRouter does), that is the cost.
- Otherwise the SDK prices each turn from the catalog, in whole micro-dollars. Fresh input, cache reads and cache writes each use their own price. A missing cache price uses the input price. A model whose price rises for long inputs is charged the highest catalog tier that the turn's input tokens are above, cache writes included. Service-tier multipliers (flex 0.5x, priority 2x) are included too.
- **Unknown pricing stays unknown.** The cost is `undefined`, never a made-up zero. A model you describe with `registerModel` has a known price.

## An agent and its workers

`res.usage` covers one run. `agent.usageReport()` returns what the agent and every worker below it have spent so far, in detail.

```ts
import { Agent } from "agent-accelerator";

const lead = new Agent({
  model: "google/gemini-4-hydrogen",
  dynamicSubagents: { model: "google/gemini-4-hydrogen" },
});
await lead.run("Compare three database engines.");

const { agent: own, workers, total } = lead.usageReport();
console.log(own.cost.totalUsd, total.cost.totalUsd, total.cacheHitRate);
for (const w of workers) {
  console.log(w.id, w.status, w.turns, w.tokens.thinking, w.cost.totalUsd);
}
```

The report is `{ agent, workers, total }`. Each line has:

| Field | Meaning |
|---|---|
| `turns` | Model calls made. |
| `tokens` | `input`, `freshInput`, `cacheRead`, `cacheWrite`, `output`, `thinking`, `total`. |
| `cacheHitRate` | From 0 to 1, or `null`. |
| `cost` | `source`, `totalUsd`, `parts` and `unpricedTurns`. |

- `agent` is the agent's own calls. `workers` is a tree. Each worker has a `status` of `open`, `closed` or `fixed` and its own `workers`. `total` is everything.
- A fixed worker (`subagents: [...]`) lists the workers it started below it, however many calls it handled. Only the newest 1,000 of them are listed one by one. The older ones are added up into one line called `older-workers`, so the total stays exact.
- Each agent records only the calls it made itself, priced per turn. Nothing is counted twice, and `total` matches the tokens in the responses of the same run.
- Everything in the report is saved with the session, so it comes back after a restart (load the session with `importSession`): the agent's own calls, its workers from `agent.workers`, its fixed workers with the workers their copies started, and the pictures of its `imageTool`s (a line with `role: "image"`). If you rename or remove a fixed worker between runs, its saved spending stays in the report under the old name, so the total never shrinks.
- An unknown price shows as `totalUsd: null`, never 0. When `unpricedTurns` is above 0, the total is a lower bound. `source` says where the cost came from: `provider`, `catalog` or `mixed`.
- Not included: one-shot scheduled-action workers. Their exact spending is in the header of each run file.

Never add up `AgentResponse.usage` of several runs to get a total. A parent's response already contains its workers. Use `usageReport()`.

## One total per conversation

An `Agent` keeps one spending total for everything it does, so give each conversation its own `Agent`. Its report is then that conversation's total, with every worker listed below it. One `Agent` that serves several `sessionId`s adds all of them into one total.

```ts
import { Agent } from "agent-accelerator";

const conversations = new Map<string, Agent>(); // in a real service, drop idle ones

function agentFor(userId: string): Agent {
  let agent = conversations.get(userId);
  if (!agent) {
    agent = new Agent({
      model: "google/gemini-4-hydrogen",
      sessionId: `chat-${userId}`,
      persist: { dir: "sessions" },
      dynamicSubagents: { model: "google/gemini-4-hydrogen" },
    });
    conversations.set(userId, agent);
  }
  return agent;
}

const agent = agentFor("alice");
await agent.run("Research this for me.");
const report = agent.usageReport();
console.log(report.total.cost.totalUsd); // this conversation, every worker included
for (const w of report.workers) console.log(w.id, w.status, w.turns, w.cost.totalUsd);
```

## Timing breakdown (`res.timing` and `agent.timings()`)

Every run also captures monotonic timing (`RunTimingTrace`) across setup, per-turn model phases, tool attempts, and background sub-agents:

- `res.timing`: top-level `RunTimingTrace` (`durationMs`, `setupMs`, `totalLlmMs`, `totalConcurrencyWaitMs`, `totalFirstByteMs`, `totalThinkingMs`, `totalOutputMs`, `totalToolsMs`, `totalSubagentsMs`, `totalHookMs`, `totalPersistMs`, and `turns: TurnTimingTrace[]`).
- `TurnTimingTrace`: per-turn hooks (`beforeRequestHookMs`, `onYieldHookMs`), concurrency wait, first byte, thinking/output windows, `tools: ToolCallTimingTrace[]` (with `beforeToolHookMs`, semaphore `concurrencyWaitMs`, per-attempt status/durations, `afterToolHookMs`, `backgroundTaskId`), and `subagents: SubagentTimingRef[]` (updated cleanly once settled).
- `res.timing.work`: the whole time of the task this run belongs to, from the first prompt to the final answer. [Worked for](#worked-for-the-whole-time-of-a-task) explains it.
- `agent.timings()`: reads all saved `RunTimingTrace` entries for the session (survives crashes via `journal.ndjson`).

## Worked for: the whole time of a task

`res.timing.durationMs` is the time of one run. When an agent hands work to background sub-agents, that is not what the user waited. The first run only starts the sub-agents and answers at once (10 seconds), the sub-agents work for ten minutes, and a later run writes the final answer (30 seconds). Showing `30 s` under that answer would be wrong. `res.timing.work` (`WorkTimingTrace`) is the whole time, from the prompt to the final answer: 10 minutes 40 seconds.

```ts
import { Agent } from "agent-accelerator";

const agent = new Agent({
  model: "google/gemini-4-hydrogen",
  dynamicSubagents: { model: "google/gemini-4-hydrogen" },
  onWake: async (stream) => {
    const res = await stream.result(); // the final answer, written when the sub-agents are done
    const seconds = Math.round((res.timing?.work?.durationMs ?? res.durationMs) / 1000);
    console.log(`Worked for ${seconds} s`); // the whole task, not only this run
  },
});

const first = await agent.run("Research the market for e-bikes.");
console.log(first.timing?.work?.endedAt === undefined ? "still working" : "done"); // the acknowledgement run
await agent.waitForIdle();
```

| Field | Meaning |
|---|---|
| `durationMs` | Elapsed time from the first prompt to the end of the run that finished the task: the figure to show as "worked for". Set only when the task has ended. |
| `activeMs` | Time spent inside runs. |
| `waitingMs` | Time no run was going: the agent was waiting for background sub-agents. Set when the task has ended. |
| `runs` | How many runs the task took. |
| `startedAt`, `endedAt` | Wall-clock times in milliseconds. `endedAt` is unset while the task goes on. |
| `id` | The id of the first run. Every run of the task carries the same `id`. |

When does the clock run?

- **It starts** when the agent leaves idle: the moment a prompt arrives, not when its model call begins.
- **It keeps going** after a run that ends with `stop` while a background sub-agent that will report back, or a [background tool](tools.md#background-tools), is still running, or its report has not reached the agent yet, or a prompt is waiting (in the queue, or a steer the run had no turn left to read). The wake turn that writes the answer, and a prompt you send meanwhile, belong to the same task.
- **It stops** on the run that ends with none of that. That run's `res.timing.work` has `endedAt`, `durationMs` and `waitingMs`. A run that fails or is aborted ends it the same way, so `err.partial.timing.work` carries the time of a failed task.
- **It also stops when no run is left to end it**, at the moment that happens: the background sub-agents were cancelled (`agent.workers.cancel`), a waiting prompt was dropped (`clearQueue()`) or refused before it started, a wake turn could not start, or the agent was closed (`close()`). Cancelling a sub-agent while a run is busy leaves the decision to that run.
- **Earlier runs** of the task show the final figure in `agent.timings()` once it is known. A response you already hold is not changed: the acknowledgement run's `work` stays open.
- **A prompt after the end starts a new task.**
- A sub-agent you start from code without `wake: true` does not keep the task open, since you wait for it yourself.

**A task survives a crash or restart.** An open task is saved with its runs, and the final figure of an earlier run is written when the task ends. When the agent starts again on the same session folder, a cut-off run, waiting prompts or a background sub-agent that is resumed keep the task going, and the time the program was down counts as waiting. If nothing is left that could continue it, the task ended where its last run ended.

The figures are wall-clock time, so a change of the computer's clock during a task skews them. A run in a named session (`run(prompt, { sessionId })`) has no `work`.

## Tips

- Cost can be `undefined`. Handle it.
- Use `SessionTelemetry` for running totals in a chat.
- To cap spending, see [Limits and retries](limits-and-retries.md).
