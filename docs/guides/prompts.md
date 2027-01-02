# Prompts

> Read, and when you must change, the prompts the SDK sends to the model.

The SDK puts a few prompts of its own in front of the model:
- the reasoning directive,
- the refusals the executor sends back when a tool call is wrong,
- the headers of worker replies,
- the manuals of the `subagents` and `scheduled_actions` tools, and a few more.

They live as plain `.md` files in `src/prompts/`, and `DEFAULT_PROMPTS` holds their text, so you can read exactly what the model sees. `AgentConfig.prompts` replaces single ones for one agent.

**Keeping the original prompt is recommended.** The shipped text is what the SDK is tested with. Treat it as the reference: copy a prompt, change what you must, and keep the parts that tell the model how to use a tool or recover from an error.

```ts
import { Agent, DEFAULT_PROMPTS } from "agent-accelerator";

console.log(DEFAULT_PROMPTS.toolSchemaError); // read the original

const agent = new Agent({
  model: "google/gemini-4-hydrogen",
  prompts: {
    toolNotFound:
      "Unknown tool '{{tool}}'.{{suggestion}} Use only the tools you were given.",
  },
});
```

Every prompt you leave out keeps its default. An unknown name, an empty text, or a text without a required placeholder throws a `ConfigError` when the agent is built. Workers (the `subagents` tool, `agent.workers`, scheduled actions) inherit the overrides.

## The prompts

`{{name}}` marks a value the SDK fills in. The placeholders in **bold** are required: they carry what the prompt is there for (the worker's reply, the schema, your context), so an override without one throws `ConfigError` instead of hiding it from the model. Leave out any other placeholder and it is simply not filled. A marker the SDK does not know stays as written.

| Name | Where the model sees it | Placeholders |
|---|---|---|
| `reasoningDirective` | End of the system prompt, when thinking is on | none |
| `structuredOutput` | System prompt, only for a model without native JSON output (after a `[Structured Output]` line) | **`{{schema}}`** |
| `additionalContext` | Start of a user turn that has `additionalContext` (then a blank line) | **`{{context}}`** |
| `toolBridge` | A short assistant turn between a tool result and the next user message, on OpenRouter and compatible endpoints | none |
| `mediaOmitted` | In place of an image, audio, video or document of an earlier turn that the model in use cannot read | `{{kind}}` |
| `toolTruncatedArguments` | Result of a call whose streamed arguments never parsed | `{{tool}}` |
| `toolNotFound` | Result of a call to an unknown tool | `{{tool}}`, `{{suggestion}}` (" Did you mean 'x'?" or empty) |
| `toolSchemaError` | Result of a call whose arguments fail the tool's schema | `{{tool}}`, `{{detail}}`, `{{keys}}`, `{{expected}}` |
| `toolRepeatBlocked` | Result of the 3rd identical call in a row (the result also carries `errorCode: "repeat_blocked"`) | `{{tool}}` |
| `toolInterrupted` | Result placed behind a call a crash or interrupt left without one | `{{tool}}`, `{{id}}` |
| `workerReplied`, `workerFailed` | The header of a `subagents` spawn/message answer | `{{id}}`, **`{{text}}`** / **`{{reason}}`** |
| `backgroundStarted` | Result of a `background: true` tool call, at once | `{{tool}}`, `{{id}}` |
| `backgroundFinished`, `backgroundFailed` | The message that brings a background tool's result later | `{{tool}}`, `{{id}}`, **`{{text}}`** / **`{{reason}}`** |
| `subagentsTool` | The `subagents` tool description | **`{{TOOLS}}`**, `{{LIMIT}}` |
| `scheduledActionsTool` | The `scheduled_actions` tool description | **`{{TOOLS}}`** |
| `compaction` | Automated user turn appended during automatic context compaction | none |

## Caching

`reasoningDirective`, `structuredOutput` and the two tool manuals are part of the cached prompt prefix. Set them once in the config, not per run, so the prefix stays stable.
