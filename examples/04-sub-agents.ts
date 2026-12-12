// Fixed sub-agents: helpers you define once. Each launches in the background and wakes the lead when settled.
// Run: bun run examples/04-sub-agents.ts
import { Agent, type AgentResponse, tool } from "agent-accelerator";
import { z } from "zod";
import { fail, MODEL } from "./_shared";

const getTopicBrief = tool({
  name: "get_topic_brief",
  description: "Get a short technical briefing for a topic.",
  input: z.object({ topic: z.string() }),
  execute: async ({ topic }) => ({
    topic,
    maturity: "TRL 6-7 (prototype in an operational environment)",
    chemistries: [
      "sulfide: best conductivity, moisture sensitive",
      "oxide: stable but brittle",
      "polymer: easy to make, runs warm",
    ],
    targets: { energyDensity: "450-500 Wh/kg", fastCharge: "10-80% in 10-12 min", cycles: ">= 1,200" },
    roadmap: ["2026: pilot lines", "2027: first premium cars", "2030: price parity"],
  }),
});

let wakeRes: AgentResponse | undefined;

const lead = new Agent({
  name: "Editorial Lead",
  instructions:
    "Call get_topic_brief, launch researcher and critic in the background, reply briefly, " +
    "and write one balanced report once their outputs arrive.",
  model: MODEL,
  tools: { get_topic_brief: getTopicBrief },
  subagents: [
    {
      name: "researcher",
      description: "Researches a topic in depth, with numbers.",
      instructions: "Investigate the topic thoroughly. Give technical breakthroughs and quantified metrics.",
    },
    {
      name: "critic",
      description: "Challenges research findings and finds hidden risks.",
      instructions: "Be a skeptical devil's advocate. Expose weak assumptions, bottlenecks and failure points.",
    },
  ],
  onWake: (stream, info) => {
    console.log(`\n\n[wake: ${info.workerName} (${info.status})]`);
    void (async () => {
      for await (const ev of stream) {
        if (ev.type === "text_delta" && ev.delta) process.stdout.write(ev.delta);
      }
      wakeRes = await stream.result();
    })();
  },
});

const initial = await lead
  .run("Commercial deployment of solid-state batteries in consumer EVs over the next 3 years", {
    stream: true,
    onDelta: (d) => process.stdout.write(d),
  })
  .catch(fail);

await lead.waitForIdle();

console.log("\n--- sub-agents ---");
for (const s of wakeRes?.subagents ?? []) {
  console.log(`${s.name}: ${s.usage.totalTokens} tokens, ${Math.round(s.durationMs)} ms, ${s.model}`);
}
console.log(
  `initial: ${initial.usage.totalTokens} tokens (${Math.round(initial.durationMs)} ms), total turns traced: ${lead.timings().length}`
);
lead.close();
