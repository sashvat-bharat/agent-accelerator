import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { Agent, fauxProvider, tool, toolContent, type ToolDefinition } from "../src/index.ts";
import { executeToolCalls, toolCallFingerprint } from "../src/tools/executor.ts";

// What the executor tells the model: a schema error shows a Zod tool's expected parameters, the repeat guard matches a
// call whatever the case of its name, `maxResultChars: Infinity` keeps a whole result, and an `afterTool` hook that
// replaces a result drops the tool's pictures unless it gives its own.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const one = async (t: ToolDefinition, args: Record<string, unknown> = {}, hooks?: Parameters<typeof executeToolCalls>[0]["hooks"]) =>
  (await executeToolCalls({ tools: { [t.name ?? "t"]: t }, toolCalls: [{ id: "c1", name: t.name ?? "t", arguments: args }], hooks }))[0]!;

describe("a schema error", () => {
  it("shows the expected parameters of a tool defined with a Zod input", async () => {
    const weather = tool({ name: "weather", description: "d", input: z.object({ city: z.string() }), execute: () => "sunny" });
    const r = await one(weather, { town: "Paris" });
    expect(r.isError).toBe(true);
    expect(String(r.result)).toContain('Expected parameters: {"type":"object","properties":{"city":{"type":"string"}}');
  });
});

describe("the repeat guard", () => {
  it("counts GetStatus and get_status as the same call", async () => {
    expect(toolCallFingerprint({ id: "a", name: "GetStatus", arguments: { x: 1 } })).toBe(toolCallFingerprint({ id: "b", name: "get_status", arguments: { x: 1 } }));
    let runs = 0;
    const getStatus = tool({ name: "get_status", description: "d", input: z.object({}), execute: () => `run ${++runs}` });
    const names = ["get_status", "GetStatus", "get_status"];
    const faux = fauxProvider([...names.map((name) => ({ toolCalls: [{ name, arguments: {} }] })), "done"]);
    const res = await new Agent({ ...faux.config, tools: { get_status: getStatus }, runRetries: 0 }).run("go");
    expect(runs).toBe(2); // the third identical call in a row is blocked
    expect(res.toolResults.at(-1)?.result).toMatchObject({ errorCode: "repeat_blocked" });
  });
});

describe("maxResultChars", () => {
  it("Infinity keeps a whole result", async () => {
    const big = "x".repeat(30_000);
    const r = await one(tool({ name: "big", description: "d", input: z.object({}), maxResultChars: Infinity, execute: () => big }));
    expect(r.result).toBe(big);
  });
});

describe("an afterTool hook", () => {
  const chart = tool({ name: "chart", description: "d", input: z.object({}), execute: () => toolContent(["chart.png", { type: "image", image: PNG, mimeType: "image/png" }]) });
  const kinds = (r: { parts?: Array<{ type: string }> }) => (r.parts ?? []).map((p) => p.type);

  it("that replaces the result drops the tool's pictures", async () => {
    const r = await one(chart, {}, { afterTool: () => ({ result: "[redacted]" }) });
    expect([r.result, kinds(r)]).toEqual(["[redacted]", []]);
  });

  it("may give the media to send instead, or none", async () => {
    const own = { type: "image" as const, image: "data:image/png;base64,AAAA", mimeType: "image/png" };
    const swapped = await one(chart, {}, { afterTool: () => ({ result: "new chart", parts: [own] }) });
    expect([swapped.result, swapped.parts]).toEqual(["new chart", [own]]);
    const none = await one(chart, {}, { afterTool: () => ({ parts: [] }) });
    expect([none.result, kinds(none)]).toEqual(["chart.png", []]);
  });

  it("that changes only isError keeps the result and its pictures", async () => {
    const r = await one(chart, {}, { afterTool: () => ({ isError: true }) });
    expect([r.result, r.isError, kinds(r)]).toEqual(["chart.png", true, ["image"]]);
  });

  it("hides ToolError messages from the model when expose is false", async () => {
    const { ToolError } = await import("../src/index.ts");
    const secret = tool({
      name: "secret",
      description: "d",
      input: z.object({}),
      execute: () => {
        throw new ToolError("db password leaked", { expose: false });
      },
    });
    const hidden = await one(secret, {});
    expect(hidden.isError).toBe(true);
    expect(String(hidden.result)).toContain("Tool execution failed");
    expect(String(hidden.result)).not.toContain("db password leaked");

    const shown = tool({
      name: "shown",
      description: "d",
      input: z.object({}),
      execute: () => {
        throw new ToolError("bad city", { expose: true });
      },
    });
    const visible = await one(shown, {});
    expect(visible.isError).toBe(true);
    expect(String(visible.result)).toContain("bad city");
  });

  it("uses resolved.name on schema errors and thrown errors when called with different casing", async () => {
    const getStatus = tool({
      name: "get_status",
      description: "d",
      input: z.object({ id: z.string() }),
      execute: () => {
        throw new Error("boom");
      },
    });
    const schemaErr = await executeToolCalls({
      tools: { get_status: getStatus },
      toolCalls: [{ id: "c1", name: "GetStatus", arguments: {} }],
    });
    expect(schemaErr[0]?.name).toBe("get_status");
    expect(String(schemaErr[0]?.result)).toContain("get_status");

    const thrownErr = await executeToolCalls({
      tools: { get_status: getStatus },
      toolCalls: [{ id: "c2", name: "GetStatus", arguments: { id: "a" } }],
    });
    expect(thrownErr[0]?.name).toBe("get_status");
    expect(String(thrownErr[0]?.result)).toContain("Error executing get_status:");
  });

  it("does not split an emoji surrogate pair when truncating a tool result", async () => {
    const emojiTool = tool({
      name: "emoji",
      description: "d",
      maxResultChars: 5,
      input: z.object({}),
      execute: () => "abcd😀ef",
    });
    const r = await one(emojiTool, {});
    const text = String(r.result);
    expect(text).toContain("abcd\n[Truncated: showing 4 of 8 chars]");
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text)).toBe(false);
  });
});
