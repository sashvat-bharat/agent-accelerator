// Dynamic sub-agents: workers launch asynchronously in the background and auto-wake the lead when settled.
// Run: bun run examples/03-multi_agent.ts
import { Agent } from "agent-accelerator";
import { fail, MODEL, SUB_AGENT_MODEL } from "./_shared";

const agent = new Agent({
  name: "Editorial Lead",
  instructions:
    "Answer simple questions directly. For research that needs several angles, start 2 focused workers with " +
    "the `subagents` tool so they run concurrently in the background, reply briefly while they work, and " +
    "synthesize their findings once delivered.",
  model: MODEL,
  dynamicSubagents: { model: SUB_AGENT_MODEL, maxSpawn: 3 },
  sessionBudget: { maxCostUsd: 5 },
  onWake: (stream, info) => {
    console.log(`\n\n[wake: ${info.workerName} (${info.status})]`);
    void (async () => {
      for await (const ev of stream) {
        if (ev.type === "text_delta" && ev.delta) process.stdout.write(ev.delta);
      }
      const res = await stream.result();
      console.log(
        `\n\n[wake done: ${res.subagents.length} workers, ${res.usage.totalTokens} tokens, ${Math.round(res.durationMs)} ms]`
      );
    })();
  },
});

const initial = await agent
  .run(
    "Research rising HBM memory prices and AI power demand using 2 background workers, and let me know once they start.",
    { stream: true, onDelta: (d) => process.stdout.write(d) }
  )
  .catch(fail);
console.log(`\n[turn 1 returned: ${initial.usage.totalTokens} tokens, ${Math.round(initial.durationMs)} ms]`);

// Continuous conversation stays unblocked while background workers finish.
const active = agent.workers.list().filter((w) => w.busy);
if (active[0]) {
  agent.workers.steer(active[0].id, "Also include 2026 forecast numbers in one line.");
}

const sideChat = await agent
  .run("While those workers finish, name the #1 supplier generally linked to HBM.", {
    stream: true,
    onDelta: (d) => process.stdout.write(d),
  })
  .catch(fail);
console.log(`\n[side chat: ${sideChat.usage.totalTokens} tokens]`);

await agent.waitForIdle();
agent.close();
