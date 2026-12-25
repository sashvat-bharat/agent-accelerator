import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { executeToolCalls } from "../src/tools/executor.ts";
import { tool } from "../src/tools/tool.ts";

const HUGE = "x".repeat(5_000);

describe("tool result char limits across error, stop, hook and schema paths", () => {
  it("caps thrown error messages, redactError output, ctx.stop reasons, and hook overrides", async () => {
    const throwing = tool({
      name: "throw_huge",
      description: "throws huge error",
      input: z.object({}),
      maxResultChars: 100,
      execute: async () => {
        throw new Error(HUGE);
      },
    });
    const redacted = tool({
      name: "redact_huge",
      description: "redacts with huge string",
      input: z.object({}),
      maxResultChars: 100,
      redactError: () => HUGE,
      execute: async () => {
        throw new Error("boom");
      },
    });
    const stopping = tool({
      name: "stop_huge",
      description: "stops with huge reason",
      input: z.object({}),
      maxResultChars: 100,
      execute: async (_args, ctx) => ctx.stop(HUGE),
    });
    const ok = tool({
      name: "ok_tool",
      description: "ok",
      input: z.object({}),
      maxResultChars: 100,
      execute: async () => "small",
    });

    const [rThrow, rRedact, rStop] = await executeToolCalls({
      toolCalls: [
        { id: "c1", name: "throw_huge", arguments: {} },
        { id: "c2", name: "redact_huge", arguments: {} },
        { id: "c3", name: "stop_huge", arguments: {} },
      ],
      tools: { throw_huge: throwing, redact_huge: redacted, stop_huge: stopping },
    });
    expect(String(rThrow?.result)).toContain("[Truncated: showing 100 of 5000 chars]");
    expect(String(rRedact?.result)).toContain("[Truncated: showing 100 of 5000 chars]");
    expect(String(rStop?.result)).toContain("[Truncated: showing 100 of 5000 chars]");

    const [rBlock] = await executeToolCalls({
      toolCalls: [{ id: "c4", name: "ok_tool", arguments: {} }],
      tools: { ok_tool: ok },
      hooks: { beforeTool: () => ({ block: HUGE }) },
    });
    expect(String(rBlock?.result)).toContain("[Truncated: showing 100 of 5009 chars]");

    const [rAfter] = await executeToolCalls({
      toolCalls: [{ id: "c5", name: "ok_tool", arguments: {} }],
      tools: { ok_tool: ok },
      hooks: { afterTool: () => ({ result: HUGE }) },
    });
    expect(String(rAfter?.result)).toContain("[Truncated: showing 100 of 5000 chars]");
  });

  it("caps Zod schema validation detail even with many failing items", async () => {
    const arrTool = tool({
      name: "items_tool",
      description: "takes numbers",
      input: z.object({ items: z.array(z.number()) }),
      execute: async () => "ok",
    });
    const [res] = await executeToolCalls({
      toolCalls: [{ id: "c1", name: "items_tool", arguments: { items: Array.from({ length: 500 }, () => "bad") } }],
      tools: { items_tool: arrTool },
    });
    expect(res?.isError).toBe(true);
    expect(String(res?.result)).toContain("[Truncated: showing 2000 of ");
  });
});
