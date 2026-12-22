import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  Agent,
  BackgroundTaskStore,
  BudgetExceededError,
  fauxProvider,
  type Message,
  sessionDirFor,
  tool,
} from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// A fresh folder for one test's sessions, removed after the test.
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-isolation-"));
  dirs.push(dir);
  return dir;
};

// The tool results of a history, as one string.
const results = (messages: Message[]): string => JSON.stringify(messages.filter((m) => m.role === "tool"));

// Everything a session folder holds about its conversation.
const saved = (dir: string): string =>
  ["session.json", "journal.ndjson"]
    .map((name) => path.join(dir, name))
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file, "utf8"))
    .join("\n");

const look = tool({
  name: "look",
  description: "Looks someone up.",
  input: z.object({ who: z.string() }),
  execute: ({ who }) => `SECRET-OF-${who}`,
});
const call = (who: string, id: string) => ({ toolCalls: [{ name: "look", arguments: { who }, id }] });

describe("a named session's waiting prompts are never saved", () => {
  it("a restart cannot run them in the Agent's own session", async () => {
    const dir = tempDir();
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const hang = tool({
      name: "hang",
      description: "Never ends.",
      input: z.object({}),
      execute: () => {
        started();
        return new Promise<string>(() => {});
      },
    });
    const first = fauxProvider([{ toolCalls: [{ name: "hang", arguments: {}, id: "c1" }] }]);
    const agent = new Agent({ ...first.config, tools: { hang }, sessionId: "alice", persist: { dir } });
    // Bob's run sits in the tool: his next prompt waits in the queue and his steer in the inbox.
    const bob = agent.run("bob first", { sessionId: "bob" });
    await running;
    const waiting = Promise.allSettled([
      bob,
      agent.run("BOB-QUEUED", { sessionId: "bob" }),
      agent.steer("BOB-STEER", { sessionId: "bob" }),
      agent.run("ALICE-NEXT"),
    ]);
    await Bun.sleep(30); // the save of the waiting prompts is coalesced
    const disk = saved(sessionDirFor(dir, "alice"));
    expect(disk).toContain("ALICE-NEXT");
    expect(disk).not.toContain("BOB-QUEUED");
    expect(disk).not.toContain("BOB-STEER");
    await agent.close();
    await waiting;

    const second = fauxProvider(["ok"], { repeatLast: true });
    const config = { ...second.config, tools: { hang }, sessionId: "alice", persist: { dir } };
    const again = new Agent({ ...config, resume: "explicit" });
    expect(again.interrupted().map((r) => r.prompt)).toEqual(["ALICE-NEXT"]);
    await again.resume();
    expect(JSON.stringify(again.context.messages)).not.toContain("BOB");
    await again.close();
  });
});

describe("a named session's tool results stay its own", () => {
  for (const mode of ["run", "stream"] as const) {
    it(`${mode}(): they never reach the default session's history or saved files`, async () => {
      const dir = tempDir();
      // Alice's first run stops at the tool-call limit, so her call "call_0" stays open; Bob's model reuses that id.
      const faux = fauxProvider([
        call("alice", "call_1"),
        call("alice-2", "call_0"),
        call("bob", "call_0"),
        "bob done",
        "alice done",
      ]);
      const agent = new Agent({
        ...faux.config,
        tools: { look },
        sessionId: "alice",
        persist: { dir },
        limits: { maxToolCallsPerRun: 1 },
      });
      const stopped = await agent.run("alice asks").then(
        () => undefined,
        (err: unknown) => err
      );
      expect(stopped).toBeInstanceOf(BudgetExceededError);

      if (mode === "run") await agent.run("bob asks", { sessionId: "bob" });
      else await agent.stream("bob asks", { sessionId: "bob" }).result();
      expect(results(agent.session("bob").context.messages)).toContain("SECRET-OF-bob");
      expect(saved(sessionDirFor(dir, "alice"))).not.toContain("SECRET-OF-bob");

      await agent.run("alice again");
      expect(results(agent.context.messages)).not.toContain("SECRET-OF-bob");
      expect(JSON.stringify(faux.calls.at(-1)?.body)).not.toContain("SECRET-OF-bob");
      await agent.close();
    });
  }
});

// A promise a test opens by hand.
const gate = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
};

// One scripted model for the agent and its helper (told apart by its instructions): "bob asks"/"alice asks" start the helper, "bob waits"/"alice waits" sit in the `hold` tool.
const helperModel = (helper: Promise<void>, launch: "subagents" | "helper") =>
  fauxProvider(
    [
      async (r) => {
        const system = JSON.stringify(r.body.messages.filter((m: Message) => m.role === "system"));
        if (system.includes("HELPER")) {
          await helper;
          return "HELPER-RESULT";
        }
        const fresh = !r.body.messages.some((m: Message) => m.role === "tool");
        const spawn = { command: "spawn", name: "helper", instructions: "HELPER", task: "find it" };
        const start = { name: launch, arguments: launch === "subagents" ? spawn : { task: "find it" } };
        if (r.lastUserText.endsWith("asks") && fresh) return { toolCalls: [start] };
        if (r.lastUserText.endsWith("asks and holds") && fresh) {
          return { toolCalls: [start, { name: "hold", arguments: {} }] };
        }
        if (r.lastUserText.endsWith("waits") && !r.body.messages.some((m: { name?: string }) => m.name === "hold")) {
          return { toolCalls: [{ name: "hold", arguments: {} }] };
        }
        return "ok";
      },
    ],
    { repeatLast: true }
  );
const holdTool = (until: Promise<void>) =>
  tool({ name: "hold", description: "Waits.", input: z.object({}), execute: () => until.then(() => "held") });
const history = (messages: Message[]): string => JSON.stringify(messages);

describe("a helper's answer goes back to the session that started it", () => {
  for (const kind of ["dynamic", "fixed"] as const) {
    it(`${kind}: it wakes that session, not the Agent's own`, async () => {
      const helper = gate();
      const faux = helperModel(helper.promise, kind === "dynamic" ? "subagents" : "helper");
      const fixed = new Agent({ ...faux.config, name: "helper", instructions: "HELPER" });
      const agent = new Agent({
        ...faux.config,
        sessionId: "alice",
        ...(kind === "dynamic" ? { dynamicSubagents: { model: faux.config.model } } : { subagents: [fixed] }),
      });
      const woken: string[] = [];
      agent.onWake((_stream, info) => woken.push(info.sessionId));
      await agent.run("bob asks", { sessionId: "bob" });
      helper.open();
      await agent.waitForIdle();
      expect(woken).toEqual(["bob"]);
      expect(history(agent.session("bob").context.messages)).toContain("HELPER-RESULT");
      expect(history(agent.context.messages)).not.toContain("HELPER-RESULT");
      await agent.close();
    });
  }

  it("waits while another session's run is active, instead of starting a second run", async () => {
    const helper = gate();
    const held = gate();
    const faux = helperModel(helper.promise, "subagents");
    const agent = new Agent({
      ...faux.config,
      tools: { hold: holdTool(held.promise) },
      sessionId: "alice",
      dynamicSubagents: { model: faux.config.model },
    });
    const woken: string[] = [];
    agent.onWake((_stream, info) => woken.push(info.sessionId));
    await agent.run("alice asks");
    const bob = agent.run("bob waits", { sessionId: "bob" });
    await Bun.sleep(20);
    helper.open();
    await Bun.sleep(30);
    expect(woken).toEqual([]);
    expect(agent.isBusy).toBe(true);
    held.open();
    await bob;
    await agent.waitForIdle();
    expect(woken).toEqual(["alice"]);
    expect(history(agent.context.messages)).toContain("HELPER-RESULT");
    expect(history(agent.session("bob").context.messages)).not.toContain("HELPER-RESULT");
    await agent.close();
  });

  it("an answer that arrives on the last turn of a named session's run still goes to that session", async () => {
    const helper = gate();
    const held = gate();
    const faux = helperModel(helper.promise, "subagents");
    const agent = new Agent({
      ...faux.config,
      tools: { hold: holdTool(held.promise) },
      sessionId: "alice",
      maxTurns: 1,
      dynamicSubagents: { model: faux.config.model },
    });
    const bob = agent.run("bob asks and holds", { sessionId: "bob" });
    await Bun.sleep(20);
    helper.open();
    await Bun.sleep(30); // the answer is now a waiting steer of Bob's run, which has no turn left to take it
    held.open();
    await bob;
    await agent.waitForIdle();
    expect(history(agent.session("bob").context.messages)).toContain("HELPER-RESULT");
    expect(history(agent.context.messages)).not.toContain("HELPER-RESULT");
    await agent.close();
  });

  it("a named session's helper is not delivered into the Agent's own session after a restart", async () => {
    const dir = tempDir();
    const helper = gate();
    const held = gate();
    const faux = helperModel(helper.promise, "subagents");
    const config = {
      ...faux.config,
      tools: { hold: holdTool(held.promise) },
      sessionId: "alice",
      persist: { dir },
      dynamicSubagents: { model: faux.config.model },
    };
    const agent = new Agent(config);
    await agent.run("bob asks", { sessionId: "bob" });
    const alice = agent.run("alice waits").catch(() => {});
    await Bun.sleep(20);
    helper.open(); // Bob's answer is ready, but Alice's run is active: it waits
    await Bun.sleep(30);
    await agent.close();
    await alice;

    const again = new Agent({ ...config, resume: "explicit" });
    held.open();
    await again.resume();
    await again.waitForIdle();
    expect(history(again.context.messages)).not.toContain("HELPER-RESULT");
    expect(BackgroundTaskStore.forSession(dir, "alice").listUndelivered()).toEqual([]);
    await again.close();
  });

  it("resume() on a running agent leaves a named session's running helper alone", async () => {
    const dir = tempDir();
    const helper = gate();
    const faux = helperModel(helper.promise, "subagents");
    const agent = new Agent({
      ...faux.config,
      sessionId: "alice",
      persist: { dir },
      dynamicSubagents: { model: faux.config.model },
    });
    await agent.run("bob asks", { sessionId: "bob" });
    await agent.resume(); // nothing was cut off
    const tasks = BackgroundTaskStore.forSession(dir, "alice");
    expect(tasks.listActive().map((task) => task.sessionId)).toEqual(["bob"]);
    helper.open();
    await agent.waitForIdle();
    expect(history(agent.session("bob").context.messages)).toContain("HELPER-RESULT");
    await agent.close();
  });

  it("a named session's helper does not keep the Agent's own task clock open", async () => {
    const helper = gate();
    const faux = helperModel(helper.promise, "subagents");
    const agent = new Agent({ ...faux.config, sessionId: "alice", dynamicSubagents: { model: faux.config.model } });
    await agent.run("bob asks", { sessionId: "bob" });
    const own = await agent.run("alice says hello");
    expect(own.timing?.work?.endedAt).toBeDefined();
    helper.open();
    await agent.waitForIdle();
    await agent.close();
  });
});

// The model does what the last user message says: `do {json}` calls the `subagents` tool with it. A helper answers at once.
const commandModel = () =>
  fauxProvider(
    [
      (r) => {
        const system = JSON.stringify(r.body.messages.filter((m: Message) => m.role === "system"));
        if (system.includes("HELPER")) return "HELPER-RESULT";
        const last = r.body.messages.at(-1) as Message;
        if (last.role === "user" && r.lastUserText.startsWith("do ")) {
          return { toolCalls: [{ name: "subagents", arguments: JSON.parse(r.lastUserText.slice(3)) }] };
        }
        return "ok";
      },
    ],
    { repeatLast: true }
  );
const SPAWN = { command: "spawn", name: "helper", instructions: "HELPER", task: "find it" };
const NONE = "Open workers:\\nnone";

// An Agent of session "alice" that saves to `dir` and can start helpers.
const boss = (faux: ReturnType<typeof commandModel>, dir: string) =>
  new Agent({ ...faux.config, sessionId: "alice", persist: { dir }, dynamicSubagents: { model: faux.config.model } });

describe("a helper belongs to the session that started it", () => {
  const command = (agent: Agent, value: object, sessionId?: string) =>
    agent.run(`do ${JSON.stringify(value)}`, sessionId ? { sessionId } : undefined);

  it("another session cannot see, message, steer or close it", async () => {
    const dir = tempDir();
    const agent = boss(commandModel(), dir);
    await command(agent, SPAWN);
    await agent.waitForIdle();
    const id = agent.workers.list()[0]!.id;
    for (const value of [
      { command: "list" },
      { command: "message", id, task: "tell me" },
      { command: "steer", id, task: "tell me" },
      { command: "close", id },
    ]) {
      await command(agent, value, "bob");
    }
    const bob = results(agent.session("bob").context.messages);
    expect(bob).toContain(NONE);
    expect(bob.match(/No worker with id/g)).toHaveLength(3);
    expect(agent.workers.list().map((w) => w.id)).toEqual([id]); // still open
    await command(agent, { command: "list" });
    expect(results(agent.context.messages)).toContain(id);
    await agent.close();
  });

  it("a named session's helper is not listed to the Agent's own, or saved with it, also after a restart", async () => {
    const dir = tempDir();
    const agent = boss(commandModel(), dir);
    await command(agent, SPAWN, "bob");
    await agent.waitForIdle();
    await command(agent, { command: "list" }, "bob");
    expect(results(agent.session("bob").context.messages)).toContain("- helper-");
    await command(agent, { command: "list" });
    expect(results(agent.context.messages)).toContain(NONE);
    expect(saved(sessionDirFor(dir, "alice"))).not.toContain("HELPER-RESULT");
    await agent.close();

    const again = boss(commandModel(), dir);
    await command(again, { command: "list" });
    expect(results(again.context.messages)).not.toContain("- helper-");
    await again.close();
  });

  it("a named session cannot copy the Agent's own conversation into a helper", async () => {
    const faux = commandModel();
    const agent = boss(faux, tempDir());
    await agent.run("ALICE-SECRET plan");
    await command(agent, { ...SPAWN, history: 1 }, "bob");
    await agent.waitForIdle();
    expect(results(agent.session("bob").context.messages)).toContain("history");
    const helperCalls = faux.calls.filter((c) => JSON.stringify(c.body).includes("HELPER") && !JSON.stringify(c.body).includes('"do '));
    expect(JSON.stringify(helperCalls)).not.toContain("ALICE-SECRET");
    expect(agent.workers.list()).toEqual([]);
    await agent.close();
  });
});
