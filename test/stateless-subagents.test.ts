import { describe, expect, it } from "bun:test";
import { Agent, fauxProvider, type Message } from "../src/index.ts";

// A stateless Agent forgets each run, but the turn that reports a sub-agent's answer still knows what was asked.

const gate = () => {
  let open!: () => void;
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { open, passed };
};
const said = (messages: Message[]): string => JSON.stringify(messages.filter((m) => m.role !== "system"));
const spawn = (name: string, task: string) => ({ name: "subagents", arguments: { command: "spawn", name, instructions: "HELPER", task } });

// "ALPHA ..." starts the helpers it names; each helper answers when its gate opens; anything else gets "ok".
const model = (helpers: Record<string, Promise<void>>) =>
  fauxProvider(
    [
      async (r) => {
        if (JSON.stringify(r.body.messages.filter((m: Message) => m.role === "system")).includes("HELPER")) {
          await helpers[r.lastUserText];
          return `ANSWER-OF-${r.lastUserText}`;
        }
        const last = r.body.messages.at(-1) as Message;
        if (last.role === "user" && r.lastUserText.startsWith("ALPHA")) {
          return { toolCalls: Object.keys(helpers).map((task) => spawn(task, task)) };
        }
        return "ok";
      },
    ],
    { repeatLast: true }
  );
const lead = (faux: ReturnType<typeof model>) =>
  new Agent({ ...faux.config, stateless: true, dynamicSubagents: { model: faux.config.model } });
// The main agent's requests that carry this text.
const requestsWith = (faux: ReturnType<typeof model>, text: string) =>
  faux.calls
    .map((c) => c.body.messages as Message[])
    .filter((messages) => !JSON.stringify(messages.filter((m) => m.role === "system")).includes("HELPER"))
    .map(said)
    .filter((conversation) => conversation.includes(text));

describe("a stateless Agent with sub-agents", () => {
  it("wakes with the question in view, and keeps it apart from other runs", async () => {
    const one = gate();
    const faux = model({ one: one.passed });
    const agent = lead(faux);
    await agent.run("ALPHA question");
    await agent.run("BRAVO question");
    one.open();
    await agent.waitForIdle();
    const [wake] = requestsWith(faux, "ANSWER-OF-one");
    expect(wake).toContain("ALPHA question");
    expect(wake).not.toContain("BRAVO");
    expect(requestsWith(faux, "BRAVO").every((c) => !c.includes("ALPHA"))).toBe(true);
    // Forgotten again afterwards.
    await agent.run("CHARLIE question");
    expect(requestsWith(faux, "CHARLIE")[0]).not.toContain("ALPHA");
  });

  it("gives a later answer of the same run the earlier one too", async () => {
    const one = gate();
    const two = gate();
    const faux = model({ one: one.passed, two: two.passed });
    const agent = lead(faux);
    await agent.run("ALPHA question");
    one.open();
    await new Promise((resolve) => setTimeout(resolve, 30));
    two.open();
    await agent.waitForIdle();
    const wake = requestsWith(faux, "ANSWER-OF-two").at(-1)!;
    expect(wake).toContain("ALPHA question");
    expect(wake).toContain("ANSWER-OF-one");
  });
});
