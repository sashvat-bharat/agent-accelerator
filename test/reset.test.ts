import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { z } from "zod";
import { Agent, ValidationError, fauxProvider, tool, type Message } from "../src/index.ts";

// `reset()` starts a new conversation that stays new: saved at once, never mid-run, and nothing of the old one arrives later.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-reset-"));
  dirs.push(dir);
  return dir;
};

// A promise a test opens by hand.
const gate = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
};
const history = (messages: Message[]): string => JSON.stringify(messages);

// "ask" starts a helper, which answers when `helper` opens; "hold" calls the `hold` tool; anything else gets "ok".
const model = (helper: Promise<void>) =>
  fauxProvider(
    [
      async (r) => {
        const system = JSON.stringify(r.body.messages.filter((m: Message) => m.role === "system"));
        if (system.includes("HELPER")) {
          await helper;
          return "HELPER-RESULT";
        }
        const last = r.body.messages.at(-1) as Message;
        if (last.role !== "user") return "ok";
        if (r.lastUserText === "ask") {
          const spawn = { command: "spawn", name: "helper", instructions: "HELPER", task: "find it" };
          return { toolCalls: [{ name: "subagents", arguments: spawn }] };
        }
        if (r.lastUserText === "hold") return { toolCalls: [{ name: "hold", arguments: {} }] };
        return "ok";
      },
    ],
    { repeatLast: true }
  );
const hold = (until: Promise<void>, started: () => void = () => {}) =>
  tool({
    name: "hold",
    description: "Waits.",
    input: z.object({}),
    execute: () => {
      started();
      return until.then(() => "held");
    },
  });

describe("reset()", () => {
  it("saves the empty conversation at once, so a restart cannot bring the old one back", async () => {
    const dir = tempDir();
    const faux = model(Promise.resolve());
    const config = { ...faux.config, sessionId: "alice", persist: { dir } };
    const agent = new Agent(config);
    await agent.run("OLD-SECRET");
    agent.reset();
    const file = fs.readFileSync(path.join(dir, "alice", "session.json"), "utf8");
    expect(file).not.toContain("OLD-SECRET");
    await agent.close();
    const again = new Agent(config);
    expect(again.context.messages).toEqual([]);
    await again.close();
  });

  it("is refused, like importSession(), while the conversation is running", async () => {
    const started = gate();
    const release = gate();
    const faux = model(Promise.resolve());
    const agent = new Agent({ ...faux.config, tools: { hold: hold(release.promise, started.open) } });
    const running = agent.run("hold");
    await started.promise;
    expect(() => agent.reset()).toThrow(ValidationError);
    expect(() => agent.importSession(agent.exportSession())).toThrow(ValidationError);
    release.open();
    await running;
    expect(history(agent.context.messages)).toContain("held");
    agent.reset();
    expect(agent.context.messages).toEqual([]);
  });

  it("cancels the conversation's running helper, so its answer never reaches the new one", async () => {
    const helper = gate();
    const faux = model(helper.promise);
    const agent = new Agent({ ...faux.config, dynamicSubagents: { model: faux.config.model } });
    const woken: string[] = [];
    agent.onWake((_stream, info) => woken.push(info.sessionId));
    await agent.run("ask");
    agent.reset();
    helper.open();
    await agent.waitForIdle();
    expect(woken).toEqual([]);
    expect(history(agent.context.messages)).not.toContain("HELPER-RESULT");
    await agent.close();
  });

  it("drops an answer that was still waiting for the conversation, also across a restart", async () => {
    const dir = tempDir();
    const helper = gate();
    const release = gate();
    const started = gate();
    const faux = model(helper.promise);
    const config = {
      ...faux.config,
      sessionId: "alice",
      persist: { dir },
      tools: { hold: hold(release.promise, started.open) },
      dynamicSubagents: { model: faux.config.model },
    };
    const agent = new Agent(config);
    await agent.run("ask");
    const other = agent.run("hold", { sessionId: "bob" }); // another session's run makes alice's answer wait
    await started.promise;
    helper.open();
    await agent.workers.waitAll();
    agent.reset();
    release.open();
    await other;
    await agent.waitForIdle();
    expect(history(agent.context.messages)).not.toContain("HELPER-RESULT");
    await agent.close();

    const again = new Agent(config);
    await again.waitForIdle();
    expect(history(again.context.messages)).not.toContain("HELPER-RESULT");
    await again.close();
  });
});
