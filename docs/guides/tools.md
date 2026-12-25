# Tools

> Let the model call your functions safely. Ask for approval, return images, and step in with hooks.

## Define a tool

A tool is a function plus a description. The model reads the description and decides when to call it.

```ts
import { Agent, tool } from "agent-accelerator";
import { z } from "zod";

const lookup_order = tool({
  description: "Look up an order by id. Read-only.",
  input: z.object({ orderId: z.string().describe("For example A-1001") }),
  idempotent: true, // safe to retry
  timeoutMs: 5_000, // best-effort deadline
  execute: async ({ orderId }, ctx) => {
    const res = await fetch(`https://api.example.com/orders/${orderId}`, {
      signal: ctx.signal, // stops the request when the run is cancelled
    });
    return res.json();
  },
});

const agent = new Agent({
  model: "google/gemini-4-hydrogen",
  tools: { lookup_order }, // the key is the tool's name
});

const res = await agent.run("Where is order A-1001?");
console.log(res.text, res.toolCalls.length);
```

Tool names match `^[a-zA-Z0-9_-]{1,64}$`, and `__proto__` is not allowed. A key is the name when the tool has none of its own, so it must match too: an agent with `tools: { "get.status": ... }` throws `ConfigError` when it is created. You can also pass an array of tools and give each a `name`. The name a model asks for is looked up among your own tools only, so a call to `constructor` or `toString` is an unknown tool.

## Tool options

| Option | What it does |
|---|---|
| `description` | What the tool does. Write it like instructions to a colleague. |
| `input` | A Zod schema (or JSON Schema) for the arguments. Describe every field. A Zod type JSON cannot carry (`z.date()`, `z.bigint()`, `z.custom()`) fails the run with a `ValidationError` before any request. `z.coerce.date()` works: the model sends an ISO date-time string and `execute` gets a `Date`. Or give `parameters` as JSON Schema to keep such a type. |
| `parameters` | The JSON Schema the model sees, when you write it yourself. It wins over the one made from `input`, which still checks the arguments. |
| `execute(args, ctx)` | Your function. Its result goes back to the model. |
| `timeoutMs` | A best-effort deadline for one attempt. Honour `ctx.signal` to really stop. |
| `idempotent` | `true` if running it twice is harmless. It allows retries and safe replay. |
| `maxAttempts` | How many attempts a transient failure gets. |
| `maxConcurrency` | How many calls of this tool run at once in the whole process: across runs, sessions, agents and worker copies that share the tool. |
| `repeatable` | Allow the same call several times in a row. |
| `replay` | `"safe"` means it may run again after a crash. |
| `background` | `true` always runs the call in the [background](#background-tools); `"auto"` adds an optional `run_in_background` boolean so the model chooses per call. |
| `maxResultChars` | Longest string result kept for the model. Default 20,000. `Infinity` keeps the whole result. |
| `redactError` | Rewrites an error message before the model sees it. |
| `strict` | Passed on to providers that support strict schemas. |

Every option is in the [Reference](../reference.md#tool-definition). Your function also gets `ctx` with `toolCallId`, `agentName`, `sessionId`, `signal`, `emit`, `log` and `stop`.

## What happens when a tool is called

1. **The name** is matched exactly, then ignoring case and format. A near miss tells the model "Did you mean…?".
2. **The arguments** are checked against your schema. A failure goes back to the model so it can fix the call, with the error and the parameters the tool expects (from `parameters`, or made from the Zod `input`). A call whose streamed JSON was cut off never runs, also when the provider opened it with empty arguments (`{}`). In a reply cut off by the output limit, a refusal or a content filter, a call whose arguments had not arrived never runs either, with every provider: an empty `{}` there is not taken as "no arguments". Arguments that a server sends as an object instead of JSON text (some OpenAI-compatible servers do) are taken as they are; any other value (a list, a number) is unusable and the call never runs.
3. **Concurrency.** Up to 8 tools of one batch run at once. A tool with `maxConcurrency` shares that many slots across the whole process (every copy of one `tool()` counts as the same tool). A call takes a slot only once its arguments are valid, and keeps it until its `execute` really ends, also after `timeoutMs` gave up on it, so a tool that ignores `ctx.signal` never runs more often than its limit.
4. **Attempts.** One attempt by default. `idempotent: true` allows up to 3 for transient failures, and an explicit `maxAttempts` wins. Timeouts are not retried unless you set `maxAttempts`.
5. **The result** is made JSON-safe and capped. Stack frames, URL `user:password@` credentials and absolute file paths (POSIX, Windows, UNC and `file:`) are removed from errors; web URLs and other text (such as API keys or secret query parameters inside error messages) are kept, so use `redactError` for tool-specific secrets. A failure becomes `Error executing <name>: …` plus a short JSON block (error code, attempts, the last progress, a "do not repeat" hint), so the model fixes only what is left. Every result has a `durationMs`, and every call emits `tool.*` events on the telemetry bus.
6. **A stop.** `ctx.stop(reason)` ends the run after the current batch. See [Ask for permission](#ask-for-permission).
7. **A log.** With `persist: { dir }`, each call also writes `tool-logs/<n>-<tool>.ndjson` in the session folder, including your `ctx.log(message, data?)` lines. The model never sees it.
8. **A repeat guard.** The third identical call in a row is answered with `repeat_blocked`. A call is identical when its arguments are the same and its name matches ignoring case and format (`GetStatus` is `get_status`). `idempotent` and `repeatable` tools are exempt.

## Return an image to the model

Return `toolContent([...])` when the model should see a file, such as a chart or a scanned page:

```ts
import { tool, toolContent } from "agent-accelerator";
import { z } from "zod";

const chart = tool({
  description: "Draws a chart and shows it to the model.",
  input: z.object({ metric: z.string() }),
  execute: async ({ metric }) =>
    toolContent([
      `Chart of ${metric}`,
      {
        type: "image",
        image: await Bun.file("chart.png").bytes(),
        mimeType: "image/png",
      },
    ]),
});
```

- Text parts become the call's result. Every provider sees them.
- Media can be bytes, a data URL, a path or a URL. It is read once and kept as inline data. A URL must point to a public host, see [Media input](media-input.md). A path must be inside `fileAccess.roots` when you set it; a path outside makes the call an error result with a `SecurityPolicyError` message, and the run goes on.
- **Google** (Gemini 3 and later) receives the media inside the result. Other providers get the text only, with one `provider_warning`.
- Only a value made by `toolContent` counts. JSON that a tool fetched from the web can never become media.
- The media is saved with the session, counts toward Google's inline size limit, and is not cut by `maxResultChars`.

## Choose which tool the model uses

`toolChoice` can be set on the agent or per run:

| Value | Meaning |
|---|---|
| `"auto"` | The model decides. |
| `"none"` | No tool is called, for the whole run. |
| `"required"` | The model must call a tool. First turn only. |
| `{ tool: "name" }` | The model must call that tool. First turn only. |
| `"validated"` | Google only. The model still decides, but every call it makes is kept valid against the schema. Other providers ignore it with one warning. |

`required` and `{ tool }` apply only to the first turn. Otherwise a run could never finish. A run that already called a tool is not forced again when it is retried (`runRetries`) or resumed, so the action is not repeated.

## Ask for permission

The SDK has no approval modes. Write the check inside `execute`, and refuse with `ctx.stop(reason)`:

```ts
import { tool } from "agent-accelerator";
import { z } from "zod";

const pay = tool({
  description: "Pay an invoice.",
  input: z.object({ invoiceId: z.string(), amount: z.number() }),
  // No timeoutMs here: it would count the time a person takes to answer.
  execute: async ({ invoiceId, amount }, ctx) => {
    if (!confirm(`Pay $${amount} for ${invoiceId}?`)) {
      ctx.stop("The user declined the payment.");
    }
    return { paid: invoiceId }; // never reached after a stop
  },
});
```

`ctx.stop` throws, so the code after it never runs.

- The reason becomes that call's result.
- Calls that run in parallel in the same batch still finish. None is skipped or aborted.
- The run then ends with `finishReason: "stopped"` and no further model turn. The agent waits for the next user message.
- A steer typed while the batch ran becomes the next run.
- The stop is saved with the call, so a crash cannot turn a "no" into a "yes". After a restart the run is closed as stopped without calling the model.

To guard a built-in tool, replace it on the agent after you create it:

```ts
import { Agent } from "agent-accelerator";

const agent = new Agent({
  model: "google/gemini-4-hydrogen",
  dynamicSubagents: { model: "google/gemini-4-hydrogen" },
});

const inner = agent.tools["subagents"]!;
agent.tools["subagents"] = {
  ...inner,
  execute: async (input, ctx) =>
    confirm("Start workers?") ? inner.execute(input, ctx) : ctx.stop("Not approved."),
};
```

## Hooks

`hooks` lets your code step in at four points of a run. Every hook is optional and may be `async`. Each gets a `ctx` with `{ agentName, sessionId, signal, turn }`. The `signal` aborts when the run is interrupted, so an approval prompt should honour it.

```ts
import { Agent, tool } from "agent-accelerator";
import { z } from "zod";

const pay_invoice = tool({
  description: "Pay an invoice.",
  input: z.object({ invoiceId: z.string(), amount: z.number() }),
  execute: async ({ invoiceId }) => ({ paid: invoiceId }),
});

const agent = new Agent({
  model: "google/gemini-4-hydrogen",
  tools: { pay_invoice },
  hooks: {
    // Approve, refuse or change a tool call BEFORE it runs.
    beforeTool: async (call) => {
      const ok = confirm(`Run ${call.name} ${JSON.stringify(call.arguments)}?`);
      if (call.name === "pay_invoice" && !ok) {
        return { block: "The user declined the payment." };
      }
      // Or return { arguments: { ...call.arguments, currency: "USD" } }
    },
    // Change a result AFTER the tool ran.
    afterTool: (call, result) => ({
      result: String(result.result).replace(/sk-\w+/g, "[redacted]"),
    }),
    // Change what is SENT to the model this turn. Saved history is untouched ({ history } replaces it).
    beforeRequest: (messages) => ({ messages: messages.slice(-20) }),
    // The model gave a final answer. Return { continue } to keep going.
    onYield: ({ text }) =>
      text.includes("TODO") ? { continue: "Finish the TODOs." } : undefined,
  },
});
```

- **`beforeTool` fails closed.** If the hook throws, the call is blocked and the error is the reason. It runs before a concurrency slot is taken, so a slow approval holds none. A blocked call emits `tool.call_blocked` with `reason: "hook_blocked"`. The model reads `Blocked: <reason>` as an error result. Rewritten arguments are checked against the tool's schema.
- **`afterTool`** gets a copy of the result and may return `{ result, parts, isError }`. A new `result` drops the pictures and files the tool returned with `toolContent`, so a hook that redacts a result never sends them; `parts` gives the media to send instead (`[]` sends none). If the hook throws, the original result is kept and a `hook.error` warning goes to the bus.
- **`beforeRequest`** gets a copy of the message list and may return `{ messages, systemPrompt }`. Keep tool calls and their results together. Keep the start of the list stable if you want cache hits.
- **`beforeRequest` can also replace the saved history** with `{ history }`. The new history is saved at once, sent this turn (unless you also return `messages`), and kept for every later turn and run. Tool calls and results are paired again (a result whose call you cut away is dropped). Messages you keep should be the same objects you were given, so the agent can keep track of where each run starts. A run with nothing left drops out of the turn list.
- **`beforeRequest` and `onYield` see how full the context is.** `ctx.inputTokens` is the input of the last model request in this conversation (unset before this process made one), and `ctx.contextWindow` is the model's window from the catalog. Write your own policy with them:
```ts
import { Agent, type Message } from "agent-accelerator";

// Your own summary, for example from a cheap model.
const summarize = async (messages: Message[]): Promise<Message> => ({ role: "user", content: `Summary of ${messages.length} earlier messages.` });

const agent = new Agent({
  model: "google/gemini-4-hydrogen",
  persist: { dir: "sessions" },
  hooks: {
    // Compact at 80%: a summary of the older messages, then the 10 newest (the same objects).
    beforeRequest: async (messages, ctx) => {
      if (!ctx.inputTokens || !ctx.contextWindow || ctx.inputTokens < 0.8 * ctx.contextWindow) return;
      const keep = messages.slice(-10);
      return { history: [await summarize(messages.slice(0, -10)), ...keep] };
    },
  },
});
```

- **`onYield`** continues in the same run, with the same `maxTurns`, budget and `AgentResponse`. A hook that always continues never ends, so set `maxTurns` or a budget. It is not called after the last turn `maxTurns` allows: the run ends with that answer. A `beforeRequest` or `onYield` that throws fails the run.
- **Workers inherit hooks**, so delegating cannot get around an approval gate. `ctx.agentName` tells the agents apart.
- An unknown hook name, or a value that is not a function, is a `ConfigError`.

## Background tools

A slow tool (a long report, a render, a slow API) does not have to hold the conversation. With `background: true` the call answers "started" at once, the model replies to the user, and the result arrives later, the way a [sub-agent's answer](workers.md) does. With `background: "auto"`, the SDK adds an optional boolean `run_in_background` parameter so the model chooses per call (omitted or `false` runs normally); the field is stripped before argument checks, `beforeTool` and `execute`. A tool with `background: "auto"` cannot define its own `run_in_background` parameter, and runs that cannot deliver later (such as scheduled runs) do not offer the field.

```ts
import { Agent, tool } from "agent-accelerator";
import { z } from "zod";

const build_report = tool({
  description: "Build the yearly sales report. Takes minutes.",
  input: z.object({ year: z.number() }),
  background: true,
  execute: async ({ year }, ctx) => {
    const res = await fetch(`https://reports.example.com/${year}`, { signal: ctx.signal });
    return res.text();
  },
});

const agent = new Agent({ model: "google/gemini-3.5-flash-lite", tools: { build_report } });
agent.onWake((stream, info) => {
  // info.kind is "tool", info.workerName is "build_report"
  void stream.result().then((res) => console.log(res.text));
});

await agent.run("Build the 2025 report, and meanwhile tell me what you will check in it.");
await agent.waitForIdle(); // only if your program would otherwise exit
```

- **What is checked first.** The arguments and `beforeTool` come first: a call they refuse is answered at once and nothing starts.
- **Where the result goes.** Into the run in progress if the agent is busy, else into a turn the agent starts by itself (`onWake`), in the session that made the call. The model gets the [`backgroundFinished` or `backgroundFailed` prompt](prompts.md); media returned with `toolContent` is delivered as its text.
- **The other options hold**: `timeoutMs`, `maxAttempts`, `maxConcurrency`, `maxResultChars`, `redactError` and `afterTool` apply to the call as usual.
- **Stopping.** `ctx.signal` belongs to the call: aborting the run that started it does not stop it. `close()` and `reset()` do, and so does cancelling a sub-agent that runs it. `ctx.stop()` has no run left to end.
- **Waiting.** `agent.waitForIdle()` and `agent.waitForSubagents()` wait for background tools too. A sub-agent reads its own before it answers. A scheduled run has nowhere to deliver a later result, so the tool runs there as usual.
- **List and cancel.** `agent.backgroundTools.list()` gives the running calls (`taskId`, `toolName`, `callId`, `sessionId`, `startedAt`, `arguments`), and `agent.backgroundTools.cancel(taskId)` stops one. A cancelled call delivers nothing, so tell the model yourself if it matters.
- **Time.** The time a background call runs counts in [`res.timing.work`](usage-and-cost.md#worked-for-the-whole-time-of-a-task), as a sub-agent's does.
- **Restarts.** With `persist: { dir }`, each call of the Agent's own session is saved under `<session>/background/`. After a restart a finished result is delivered, and a call that was still running is run again only if the tool is `idempotent: true` or `replay: "safe"` (arguments checks and `beforeTool` again). Any other is reported to the model as interrupted: it may have partly run. A named session's calls live in memory only.

## After a crash

When a run is cut off, a tool call that already has a saved result is never run again. A call that has none runs again only if the tool is `idempotent: true` or `replay: "safe"`. Any other tool gets an "interrupted, may have partly run" result, and the model decides what to do. Mark a tool `replay: "safe"` only if running it twice is harmless, or if it guards itself with an id.

## Tips

- Describe every field with `.describe()`.
- Mark read-only tools `idempotent`. Leave tools with side effects at one attempt, and make them safe with an id.
- Always pass `ctx.signal` to `fetch` and database calls.
- Return what the model needs, not huge payloads.
- The SDK has three built-in tools: `subagents`, `scheduled_actions` and `get_datetime`. See [Sub-agents](workers.md) and [Scheduled actions](scheduled-actions.md).
