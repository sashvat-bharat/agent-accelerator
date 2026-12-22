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
