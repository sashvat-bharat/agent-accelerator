import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { executeToolCalls } from "../src/tools/executor.ts";
import { tool } from "../src/tools/tool.ts";

describe("tool retry safety", () => {
  it("refuses to retry a timed-out tool whose previous attempt is still running", async () => {
    let runs = 0;
    let release!: () => void;
    const stuck = new Promise<void>((r) => (release = r));
    const t = tool({
      name: "slow_ignore",
      description: "ignores abort signal",
      input: z.object({}),
      timeoutMs: 25,
      maxAttempts: 3,
      execute: async () => {
        runs++;
        await stuck;
        return "done";
      },
    });
    const results = await executeToolCalls({ toolCalls: [{ id: "c1", name: "slow_ignore", arguments: {} }], tools: { slow_ignore: t } });
    expect(runs).toBe(1);
    expect(results[0]?.isError).toBe(true);
    expect(results[0]?.timing?.status).toBe("timed_out");
    release();
  });

  it("retries an idempotent tool on a network ETIMEDOUT error", async () => {
    let runs = 0;
    const t = tool({
      name: "net_call",
      description: "network error",
      input: z.object({}),
      idempotent: true,
      execute: async () => {
        runs++;
        if (runs < 3) {
          throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
        }
        return "ok";
      },
    });
    const results = await executeToolCalls({ toolCalls: [{ id: "c1", name: "net_call", arguments: {} }], tools: { net_call: t } });
    expect(runs).toBe(3);
    expect(results[0]?.isError).toBe(false);
    expect(results[0]?.result).toBe("ok");
  });
});
