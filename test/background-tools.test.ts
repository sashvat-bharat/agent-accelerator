import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { Agent, fauxProvider, tool, type AgentConfig, type BackgroundWakeInfo, type Message } from "../src/index.ts";

// `tool({ background: true })`: the call answers "started" at once, and its result arrives later like a sub-agent's.

const gate = () => {
  let open!: () => void;
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { open, passed };
};
const said = (messages: Message[]): string => JSON.stringify(messages);

// A slow tool that waits for `until`, noting its signal.
const slow = (until: Promise<void>, seen: { signal?: AbortSignal; runs: number } = { runs: 0 }) =>
  tool({
    name: "slow",
    description: "Takes long.",
    background: true,
    input: z.object({ job: z.string() }),
    execute: async ({ job }, ctx) => {
      seen.signal = ctx.signal;
      seen.runs++;
      await until;
      if (job === "bad") throw new Error("the job broke");
      return `RESULT-OF-${job}`;
    },
  });
const call = (job: unknown) => ({ toolCalls: [{ name: "slow", arguments: { job }, id: "c1" }] });
// "start X" calls the slow tool with job X, "hold please" the hold tool; anything else gets "ok".
const model = () =>
  fauxProvider(
    [
      (r) => {
        const last = r.body.messages.at(-1) as Message;
        if (last.role === "user" && r.lastUserText.startsWith("start ")) return call(r.lastUserText.slice(6));
        if (last.role === "user" && r.lastUserText === "hold please") return { toolCalls: [{ name: "hold", arguments: {}, id: "h1" }] };
        return "ok";
      },
    ],
    { repeatLast: true }
  );
const setup = (until: Promise<void>, extra: Partial<AgentConfig> = {}) => {
  const faux = model();
  const seen: { signal?: AbortSignal; runs: number } = { runs: 0 };
  const agent = new Agent({ ...faux.config, tools: { slow: slow(until, seen) }, ...extra });
  const wakes: BackgroundWakeInfo[] = [];
  agent.onWake((_stream, info) => void wakes.push(info));
  return { faux, agent, seen, wakes };
};

for (const mode of ["run", "stream"] as const) {
  const send = (agent: Agent, prompt: string) => (mode === "run" ? agent.run(prompt) : agent.stream(prompt).result());

  describe(`a background tool (${mode}())`, () => {
    it("lets the run end at once and delivers its result through a wake turn", async () => {
      const held = gate();
      const { agent, wakes } = setup(held.passed);
      const res = await send(agent, "start alpha");
      expect(res.text).toBe("ok");
      expect(res.toolResults[0]!.result).toContain("slow is running in the background as task slow-");
      expect(res.timing!.turns[0]!.tools[0]!.status).toBe("background_started");
      expect(said(agent.context.messages)).not.toContain("RESULT-OF-alpha");
      held.open();
      await agent.waitForIdle();
      expect(wakes.map((w) => [w.kind, w.workerName, w.workerId, w.status])).toEqual([["tool", "slow", "c1", "completed"]]);
      expect(said(agent.context.messages)).toContain(`[background slow ${wakes[0]!.taskId}] finished:\\nRESULT-OF-alpha`);
    });

    it("reports a failed call as failed", async () => {
      const held = gate();
      const { agent, wakes } = setup(held.passed);
      await send(agent, "start bad");
      held.open();
      await agent.waitForIdle();
      expect(wakes.map((w) => w.status)).toEqual(["failed"]);
      expect(said(agent.context.messages)).toContain("the job broke");
    });

    it("answers at once, and starts nothing, when its checks refuse the call", async () => {
      const refused = setup(Promise.resolve(), { hooks: { beforeTool: () => ({ block: "not allowed" }) } });
      const res = await send(refused.agent, "start alpha");
      expect(res.toolResults[0]!.result).toBe("Blocked: not allowed");
      const faux = fauxProvider([call(7), "ok"]);
      const agent = new Agent({ ...faux.config, tools: { slow: slow(Promise.resolve()) } });
      expect((await send(agent, "start")).toolResults[0]!.result).toContain("Schema validation error");
      expect([refused.seen.runs, refused.wakes.length, faux.calls.length]).toEqual([0, 0, 2]);
    });
  });
}

describe("a background tool's lifetime", () => {
  it("joins the run in flight when it ends during one", async () => {
    const held = gate();
    const next = gate();
    const faux = model();
    const hold = tool({
      name: "hold",
      description: "Waits.",
      input: z.object({}),
      execute: async () => {
        held.open(); // the slow call ends while this run is busy
        await next.passed;
        return "held";
      },
    });
    const agent = new Agent({ ...faux.config, tools: { slow: slow(held.passed), hold } });
    let woken = 0;
    agent.onWake(() => void woken++);
    await agent.run("start alpha");
    const second = agent.run("hold please");
    await held.passed;
    await new Promise((resolve) => setTimeout(resolve, 10));
    next.open();
    await second;
    await agent.waitForIdle();
    expect(said(agent.context.messages)).toContain("RESULT-OF-alpha");
    expect(woken).toBe(0); // no turn of its own: the busy run read it
  });

  it("is not stopped by an abort of the run that started it, but is by close() and reset()", async () => {
    for (const end of ["close", "reset"] as const) {
      const held = gate();
      const { agent, seen, wakes } = setup(held.passed);
      const controller = new AbortController();
      await agent.run("start alpha", { signal: controller.signal });
      controller.abort();
      expect(seen.signal!.aborted).toBe(false);
      if (end === "close") await agent.close();
      else agent.reset();
      expect(seen.signal!.aborted).toBe(true);
      held.open();
      await agent.waitForSubagents();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(wakes).toHaveLength(0);
    }
  });

  it("is read by a worker before the worker answers", async () => {
    const faux = model();
    const agent = new Agent({
      ...faux.config,
      dynamicSubagents: { model: faux.config.model, tools: { slow: slow(new Promise((r) => setTimeout(r, 20))) } },
    });
    const { id } = await agent.workers.spawn({ name: "w", task: "start alpha", tools: ["slow"] });
    await agent.workers.wait(id);
    expect(said(faux.calls.at(-1)!.body.messages as Message[])).toContain("RESULT-OF-alpha");
  });

  it("does not hold up a batch of more calls than run at once", async () => {
    const held = gate();
    const faux = fauxProvider([
      { toolCalls: Array.from({ length: 12 }, (_, i) => ({ name: "slow", arguments: { job: `j${i}` }, id: `c${i}` })) },
      "ok",
    ]);
    const agent = new Agent({ ...faux.config, tools: { slow: slow(held.passed) } });
    const res = await agent.run("go");
    expect(res.toolResults).toHaveLength(12);
    held.open();
    await agent.waitForIdle();
    expect(said(agent.context.messages)).toContain("RESULT-OF-j11");
  });
});

describe("listing and cancelling background tool calls", () => {
  it("lists the running call and cancels it, even when the tool ignores its signal", async () => {
    const { agent, seen, wakes } = setup(new Promise<void>(() => {}));
    await agent.run("start alpha");
    const [running] = agent.backgroundTools.list();
    expect([running!.toolName, running!.callId, running!.sessionId, running!.arguments]).toEqual([
      "slow",
      "c1",
      agent.sessionId,
      { job: "alpha" },
    ]);
    const waiting = agent.waitForIdle(); // already waiting when the call is cancelled
    expect(agent.backgroundTools.cancel(running!.taskId)).toBe(true);
    await waiting;
    expect(seen.signal!.aborted).toBe(true);
    expect([agent.backgroundTools.list(), agent.backgroundTools.cancel(running!.taskId), wakes.length]).toEqual([[], false, 0]);
  });

  it("counts the time of a running call in the 'worked for' figure, and ends it when the call is cancelled", async () => {
    const held = gate();
    const { agent } = setup(held.passed);
    let answered: Promise<number | undefined> | undefined;
    agent.onWake((stream) => void (answered = stream.result().then((res) => res.timing?.work?.durationMs)));
    const first = await agent.run("start alpha");
    expect(first.timing!.work!.endedAt).toBeUndefined(); // still going
    await new Promise((resolve) => setTimeout(resolve, 80));
    held.open();
    await agent.waitForIdle();
    expect(await answered!).toBeGreaterThanOrEqual(75);

    const stuck = setup(new Promise<void>(() => {}));
    await stuck.agent.run("start alpha");
    stuck.agent.backgroundTools.cancel(stuck.agent.backgroundTools.list()[0]!.taskId);
    expect(stuck.agent.runMarks.at(-1)!.timing!.work!.endedAt).toBeDefined();
  });
});

describe('background: "auto" (per-call choice)', () => {
  it("exposes run_in_background in the schema, strips it before validation/hooks/execute, and lets the model choose per call", async () => {
    for (const mode of ["run", "stream"] as const) {
      const seenArgs: Array<Record<string, unknown>> = [];
      const hookArgs: Array<Record<string, unknown>> = [];
      const held = gate();
      const autoTool = tool({
        name: "report",
        description: "Builds a report.",
        background: "auto",
        strict: true,
        input: z.object({ year: z.number() }).strict(),
        execute: async (args) => {
          seenArgs.push(args as unknown as Record<string, unknown>);
          if (args.year === 2025) await held.passed;
          return `REPORT-${args.year}`;
        },
      });
      const faux = fauxProvider(
        [
          { toolCalls: [{ id: "c1", name: "report", arguments: { year: 2024 } }] },
          "sync done",
          { toolCalls: [{ id: "c2", name: "report", arguments: { year: 2024, run_in_background: false } }] },
          "false done",
          { toolCalls: [{ id: "c3", name: "report", arguments: { year: 2025, run_in_background: true } }] },
          "bg started",
        ],
        { repeatLast: true }
      );
      const agent = new Agent({
        ...faux.config,
        tools: { report: autoTool },
        hooks: {
          beforeTool: (call) => {
            hookArgs.push(call.arguments);
            return undefined;
          },
        },
      });
      const wakes: BackgroundWakeInfo[] = [];
      agent.onWake((_s, info) => void wakes.push(info));
      const send = (p: string) => (mode === "run" ? agent.run(p) : agent.stream(p).result());

      const r1 = await send("sync");
      expect(r1.toolResults[0]?.result).toBe("REPORT-2024");
      const r2 = await send("explicit false");
      expect(r2.toolResults[0]?.result).toBe("REPORT-2024");
      const r3 = await send("bg");
      expect(String(r3.toolResults[0]?.result)).toContain("report is running in the background as task report-");
      expect(wakes).toHaveLength(0);

      // Schema exposes optional run_in_background and omits strict so strict providers accept it.
      const sentTool = (faux.calls[0]?.body as { tools?: Array<{ function?: { name: string; parameters?: { properties?: Record<string, unknown>; required?: string[] }; strict?: boolean } }> }).tools?.find(
        (t) => t.function?.name === "report"
      );
      expect(sentTool?.function?.parameters?.properties?.["run_in_background"]).toEqual(
        expect.objectContaining({ type: "boolean" })
      );
      expect(sentTool?.function?.parameters?.required ?? []).not.toContain("run_in_background");
      expect(sentTool?.function?.strict).toBeUndefined();

      held.open();
      await agent.waitForIdle();
      expect(wakes.map((w) => w.status)).toEqual(["completed"]);
      // Stripped everywhere (strict Zod object passed cleanly, beforeTool and execute never saw run_in_background).
      expect(hookArgs).toEqual([{ year: 2024 }, { year: 2024 }, { year: 2025 }]);
      expect(seenArgs).toEqual([{ year: 2024 }, { year: 2024 }, { year: 2025 }]);
    }
  });

  it("refuses a tool with background: 'auto' that already defines run_in_background", () => {
    expect(() =>
      tool({
        name: "clash",
        description: "Conflicts with reserved arg.",
        background: "auto",
        input: z.object({ run_in_background: z.boolean() }),
        execute: async () => "no",
      })
    ).toThrow(/run_in_background/);
  });

  it("omits run_in_background when the run cannot deliver later", async () => {
    const { toStandardToolDeclarations } = await import("../src/tools/tool.ts");
    const autoTool = tool({
      name: "report",
      description: "Builds a report.",
      background: "auto",
      input: z.object({ year: z.number() }),
      execute: async () => "ok",
    });
    const decl = toStandardToolDeclarations({ report: autoTool }, { offerAutoBackground: false })[0];
    expect((decl?.parameters?.properties as Record<string, unknown>)?.["run_in_background"]).toBeUndefined();
  });
});
