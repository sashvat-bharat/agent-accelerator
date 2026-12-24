# Agents

> Create an `Agent`, run it, get structured JSON back, and let a program edit an agent's setup.

## Create and run an agent

```ts
import { Agent } from "agent-accelerator";

const agent = new Agent({
  name: "support",
  model: "google/gemini-4-hydrogen",
  instructions: "You are a friendly support agent. Be brief.",
  maxTurns: 10,
});

const res = await agent.run("My invoice is wrong.");
console.log(res.text);
```

`instructions` is the system prompt. `maxTurns` stops a run that keeps calling tools. Without it, the number of turns is unlimited.

## Change something for one turn

Put anything that changes from turn to turn in `additionalContext` or in the message itself, and keep `instructions` the same. A stable prompt lets the provider reuse its cache, which makes calls cheaper and faster.

```ts
import { Agent } from "agent-accelerator";

const agent = new Agent({
  model: "google/gemini-4-hydrogen",
  instructions: "You are a friendly support agent. Be brief.",
});

const res = await agent.run("What is my plan?", {
  additionalContext: "Customer plan: Pro",
});
console.log(res.text);
```

## What you can call

| Method | Use it for |
|---|---|
| `run(prompt, options?)` | One call. Resolves to an `AgentResponse`. The prompt is a string or a list of `ContentPart`. |
| `stream(prompt, options?)` | The same run as a stream of events. See [Streaming and steering](streaming-and-steering.md). |
| `ask(prompt, stream?)` | A shorthand for `run`. With `true` it gives you the text pieces. |
| `reset()` | Clears the conversation and keeps the settings. Spending totals are kept. |
| `session(id?)`, `disposeSession(id)`, `clearSessions()` | Separate in-memory conversations. `run(prompt, { sessionId })` keeps one history per id. |
| `exportSession()`, `importSession()` | Take a snapshot of the conversation and restore it. See [Sessions](sessions.md). |
| `close()`, `isClosed` | Lets go of everything the agent holds, for good. See [Close an agent](#close-an-agent). |

Every option of `AgentConfig` and of a run is listed in the [Reference](../reference.md).

## Close an agent

Call `close()` when an agent is done, for example at the end of each request in a server that creates one agent per request. Without it, an agent's state stays in the process until it exits.

```ts
import { Agent } from "agent-accelerator";

const agent = new Agent({ model: "google/gemini-4-hydrogen", persist: { dir: "sessions" } });
try {
  console.log((await agent.run("Hello")).text);
} finally {
  agent.close();
}
```

- It lets go of the session folder's lock, so another process may open the session. A folder where nothing was saved is removed.
- It closes the agent's open workers (their sessions stay saved, and `usageReport()` still counts them).
- It forgets the provider state of the agent's sessions (Google chains, which provider served the last turn), its telemetry folder and its scheduled-action registration.
- A save that is still pending is written first. Nothing is written afterwards, so a new `Agent` with the same `sessionId` continues the conversation, as after a restart.
- A run that is still active is aborted with `AbortError`. Prompts that are still waiting are rejected the same way, but the saved session keeps them.
- Afterwards `isClosed` is `true`, and calls that start work (`run`, `stream`, `steer`, `queue`, `resume`, `importSession`, `workers.spawn`, `workers.message`) throw `ValidationError`. A second `close()` does nothing.

## One-shot agents

`stateless: true` clears the conversation around every run. Use it for a judge or a classifier that should never see earlier messages. With sub-agents, the turn that reports a sub-agent's answer still sees the run that started it; no other run's messages.

## Get JSON back

Give the agent a schema and read `res.parsed`:

```ts
import { Agent, ValidationError } from "agent-accelerator";
import { z } from "zod";

const Invoice = z.object({
  vendor: z.string(),
  total: z.number(),
  currency: z.string(),
});
const agent = new Agent({
  model: "google/gemini-4-hydrogen",
  output: Invoice,
});

try {
  const res = await agent.run("Acme Ltd charged 120.50 EUR for hosting.");
  const invoice = Invoice.parse(res.parsed); // typed and checked
  console.log(invoice.vendor, invoice.total);
} catch (err) {
  if (err instanceof ValidationError) console.error("Answer did not match");
  else throw err;
}
```

- `output` accepts a Zod schema, a JSON Schema object, or `{ name, description, schema, strict }`.
- A Zod schema is converted to JSON Schema with Zod's own converter. A type JSON cannot carry (`z.date()`, `z.bigint()`, `z.map()`, `z.set()`, `z.custom()`) throws a `ValidationError` when the Agent is created, with Zod's reason. Use `z.iso.datetime()` or `z.coerce.date()` for a date (the model is asked for an ISO date-time string, and Zod turns it into a `Date`), or give a JSON Schema. `z.coerce.bigint()` is asked for as a string. A transform is described by its input side, which is what the model writes.
- The final answer is constrained on every provider and checked into `res.parsed`. Turns that only call tools are skipped.
- If a model has no native JSON support, the SDK asks for JSON in the prompt, checks the answer itself, and warns once.
- Keep schemas small and describe each field.

## Let a program edit an agent

The SDK gives you the pieces for an agent that improves itself. The loop that decides what to change (tests, scoring, rolling back) is yours. A program may edit only three things: `model`, `instructions` and `tools`. Limits, budgets, keys and everything else stay with you.

```ts
import { Agent, tool } from "agent-accelerator";
import { z } from "zod";

const named = (name: string) =>
  tool({
    description: `The ${name} tool.`,
    input: z.object({}),
    execute: async () => name,
  });

// Your full config. `tools` is the pool the agent may pick from.
const base = {
  model: "openai/gpt-5.5",
  instructions: "You answer support questions.",
  tools: { search: named("search"), readFile: named("readFile") },
  budget: { maxCostUsd: 2 },
  maxTurns: 20,
};
const agent = new Agent(base);

// What can be edited, as plain JSON you can show to a model or store.
console.log(agent.toConfig());
// { model: "openai/gpt-5.5", instructions: "...", tools: ["search", "readFile"] }

// Build a new agent with the edits.
const next = Agent.fromConfig(
  { ...agent.toConfig(), instructions: "Be brief.", tools: ["search"] },
  base,
);
```

- **Tools are names.** They are picked from `base.tools`, by their key or by the name the model sees (the tool's `name`). A name that is not in the pool throws a `ConfigError` that lists the names that are. Leave `tools` out to keep all of them.
- **Any other key is ignored** and reported once as `config.not_editable` on the telemetry bus.
- **The model list limits the model.** A model outside your `setModels` list throws `ModelNotAllowedError` when the agent is built. See [Allowed models](allowed-models.md).
- **Keys stay with their provider.** `toConfig()` has no keys. A new model keeps the `apiKey`, `baseUrl` and `headers` of `base` (top-level or inside a model helper) only when it names the same provider as `base.model`. `gemini/` and `google/` count as one. For another provider, or a model written without a provider, they are dropped, and the key comes from that provider's environment variable.
- **You get a new agent.** `fromConfig` never changes the old one. Give `base` the same `sessionId` and `persist` to continue the saved conversation with the new settings.
- **Tool code is yours.** To let a program edit a tool's code, keep each tool in its own file. Loading the edited file again is up to you.

## Tips

- Keep `instructions` and the order of your tools the same from call to call.
- Set a finite `maxTurns` in services. See [Limits and retries](limits-and-retries.md).
- An `Agent` does one run at a time. A second call while it is busy is steered or queued.
- To step in during a run, use `hooks`. See [Tools](tools.md#hooks).
