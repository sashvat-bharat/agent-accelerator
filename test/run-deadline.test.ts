import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { Agent, BudgetExceededError, fauxProvider, tool } from "../src/index.ts";

// `limits.deadlineMs` ends a run when its time is up, also in the middle of a model call or a tool.

const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: any) => e);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const start = (agent: Agent, mode: "run" | "stream", signal?: AbortSignal) =>
  mode === "run" ? agent.run("q", { signal }) : agent.stream("q", { signal }).result();

for (const mode of ["run", "stream"] as const) {
  describe(`limits.deadlineMs (${mode}())`, () => {
    it("stops a model call that is still running, and fails like any limit", async () => {
      // This model ignores its signal and answers late.
      const faux = fauxProvider([async () => wait(400).then(() => "late")]);
      const agent = new Agent({ ...faux.config, limits: { deadlineMs: 50 } });
      const started = Date.now();
      const err = await failure(start(agent, mode));
      expect(err).toBeInstanceOf(BudgetExceededError);
      expect(Date.now() - started).toBeLessThan(300);
      expect(err.partial.turns).toBe(1);
      expect(agent.context.messages.map((m) => m.role)).toEqual(["user"]);
    });

    it("cancels a tool that is still running, and keeps what ran on record", async () => {
      let cancelled = false;
      const slow = tool({
        name: "slow",
        description: "Waits.",
        input: z.object({}),
        execute: (_a, ctx) =>
          new Promise<string>((resolve) => {
            ctx.signal?.addEventListener("abort", () => {
              cancelled = true;
              resolve("stopped");
            });
          }),
      });
      const faux = fauxProvider([{ toolCalls: [{ name: "slow", arguments: {}, id: "c1" }] }, "never"]);
      const agent = new Agent({ ...faux.config, tools: { slow }, limits: { deadlineMs: 60 } });
      const err = await failure(start(agent, mode));
      expect([err.name, cancelled, faux.calls.length]).toEqual(["BudgetExceededError", true, 1]);
      expect(agent.context.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    });

    it("leaves a caller's own abort an AbortError, and a quick run alone", async () => {
      const slow = tool({ name: "slow", description: "Waits.", input: z.object({}), execute: () => wait(100).then(() => "done") });
      const faux = fauxProvider([{ toolCalls: [{ name: "slow", arguments: {}, id: "c1" }] }, "quick"]);
      const agent = new Agent({ ...faux.config, tools: { slow }, limits: { deadlineMs: 5_000 } });
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      expect((await failure(start(agent, mode, controller.signal))).name).toBe("AbortError");
      expect((await start(agent, mode)).text).toBe("quick");
    });
  });
}
