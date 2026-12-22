import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { z } from "zod";
import { Agent, BudgetExceededError, fauxProvider, type Message, sessionDirFor, tool } from "../src/index.ts";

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
