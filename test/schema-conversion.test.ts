import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Agent, ValidationError, tool } from "../src/index.ts";
import { normalizeStructuredOutput } from "../src/providers.ts";
import { toStandardToolDeclarations } from "../src/tools/tool.ts";
import { chatReply, recordingFetch } from "./helpers.ts";

// A Zod schema the model must follow is converted to JSON Schema. One that cannot be converted is refused with the
// reason, before any request, instead of being sent as a wrong schema the reply could never match.

describe("structured output", () => {
  test("a Zod type JSON cannot carry is refused when the Agent is created, naming the option and the reason", () => {
    const make = (output: unknown) => () => new Agent({ model: "groq/m", apiKey: "k", output: output as never });
    expect(make(z.object({ when: z.date(), n: z.number() }))).toThrow(ValidationError);
    expect(make(z.object({ when: z.date() }))).toThrow(/of `output` cannot be converted.*a z\.date\(\) part cannot be represented/);
    expect(make({ name: "dates", schema: z.array(z.date()) })).toThrow(/of `output.schema` cannot be converted/);
    expect(make(z.union([z.string(), z.bigint()]))).toThrow(/a z\.bigint\(\) part cannot be represented/);
  });

  test("never an empty object or a string in place of the real type", () => {
    for (const schema of [z.date(), z.object({ m: z.map(z.string(), z.number()) }), z.object({ c: z.custom<string>(() => true) })]) {
      expect(() => normalizeStructuredOutput(schema)).toThrow(ValidationError);
    }
  });

  test("a transform is described by its input side, which is what the model writes", () => {
    const spec = normalizeStructuredOutput(z.object({ size: z.string().transform((v) => v.length) }));
    expect(spec?.schema).toMatchObject({ type: "object", properties: { size: { type: "string" } }, required: ["size"] });
  });

  test("a coerced date or bigint asks the model for the string it parses (an ISO date-time for a date)", () => {
    const spec = normalizeStructuredOutput(
      z.object({
        at: z.coerce.date().describe("when it happened"),
        days: z.array(z.coerce.date()),
        big: z.coerce.bigint().optional(),
      })
    );
    expect(spec?.schema).toEqual({
      type: "object",
      properties: {
        at: { type: "string", format: "date-time", description: "when it happened" },
        days: { type: "array", items: { type: "string", format: "date-time" } },
        big: { type: "string" },
      },
      required: ["at", "days"],
    });
    expect(normalizeStructuredOutput(z.coerce.date())?.schema).toEqual({ type: "string", format: "date-time" });
  });

  test("next to a coerced date, any other part JSON cannot carry is still refused, and named", () => {
    const withOther = (other: z.ZodType) => () => normalizeStructuredOutput(z.object({ at: z.coerce.date(), other }));
    expect(withOther(z.date().describe("a described date"))).toThrow(/a z\.date\(\) part cannot be represented/);
    expect(withOther(z.map(z.string(), z.number()))).toThrow(/a z\.map\(\) part cannot be represented/);
    expect(withOther(z.custom<string>(() => true))).toThrow(/a z\.custom\(\) part cannot be represented/);
    expect(withOther(z.set(z.string()))).toThrow(/a z\.set\(\) part cannot be represented/);
    expect(normalizeStructuredOutput(z.object({ at: z.coerce.date(), x: z.any(), y: z.unknown() }))?.schema).toMatchObject({
      properties: { at: { format: "date-time" }, x: {}, y: {} },
    });
  });

  test("a schema Zod can convert is unchanged", () => {
    expect(normalizeStructuredOutput(z.object({ city: z.string() }))?.schema).toEqual({
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
      additionalProperties: false,
    });
  });
});

describe("tool input", () => {
  test("a tool whose input cannot be converted fails the run before any request, naming the tool", async () => {
    const net = recordingFetch(() => chatReply("hi"));
    const stamp = tool({ description: "d", input: z.object({ at: z.date() }), execute: () => "ok" });
    const agent = new Agent({ model: "groq/m", apiKey: "k", fetch: net.fn, runRetries: 0, tools: { stamp } });
    const err = await agent.run("go").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toContain('The Zod schema of tool "stamp" cannot be converted');
    expect(net.calls).toHaveLength(0);
  });

  test("a tool with a coerced date input runs: the model is asked for a date-time string and the tool gets a Date", async () => {
    let got: unknown;
    const when = tool({ description: "d", input: z.object({ at: z.coerce.date() }), execute: ({ at }) => ((got = at), "ok") });
    expect(toStandardToolDeclarations({ when })[0]?.parameters).toMatchObject({ properties: { at: { type: "string", format: "date-time" } } });
    const call = () =>
      new Response(
      JSON.stringify({
        id: "c",
        choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "when", arguments: '{"at":"2026-12-02T10:00:00Z"}' } }] }, finish_reason: "tool_calls" }],
      })
    );
    const net = recordingFetch(call, () => chatReply("done"));
    await new Agent({ model: "acme-coerce/m", apiKey: "k", baseUrl: "https://coerce.example/v1", fetch: net.fn, runRetries: 0, tools: { when } }).run("go");
    expect(got).toBeInstanceOf(Date);
    expect((got as Date).toISOString()).toBe("2026-12-02T10:00:00.000Z");
  });

  test("a tool with `parameters` given as JSON Schema keeps working with any Zod input", () => {
    const stamp = tool({
      name: "stamp",
      description: "d",
      input: z.object({ at: z.coerce.date() }),
      parameters: { type: "object", properties: { at: { type: "string", format: "date-time" } }, required: ["at"] },
      execute: () => "ok",
    });
    expect(toStandardToolDeclarations([stamp])[0]?.parameters).toMatchObject({ properties: { at: { format: "date-time" } } });
  });
});

describe("schemas that are not Zod 4", () => {
  // A Zod-3-style object: `_def` and `parse`, its shape behind `_def.shape()`.
  const zod3Object = {
    parse: (v: unknown) => v,
    _def: { typeName: "ZodObject", shape: () => ({ name: { _def: { typeName: "ZodString" } } }) },
  };

  test("an object shape that can be read is converted as before", () => {
    expect(normalizeStructuredOutput(zod3Object)?.schema).toEqual({
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    });
  });

  test("one whose shape cannot be read is refused, never sent as it is or as an empty object", () => {
    const zod3Array = { parse: (v: unknown) => v, _def: { typeName: "ZodArray" } };
    expect(() => normalizeStructuredOutput(zod3Array)).toThrow(/not a Zod 4 schema and its object shape cannot be read/);
    expect(() => toStandardToolDeclarations([{ name: "t", description: "d", input: zod3Array as never, execute: () => "x" }])).toThrow(
      /of tool "t"/
    );
  });

  test("inlines $ref against $defs for plain JSON Schemas before stripping for Google", async () => {
    const { stripSchemaForGoogle, zodToJsonSchema } = await import("../src/tools/schema.ts");
    const raw = {
      type: "object",
      $defs: { Point: { type: "object", properties: { x: { type: "number" } }, required: ["x"] } },
      properties: { start: { $ref: "#/$defs/Point" } },
      required: ["start"],
    };
    const converted = zodToJsonSchema(raw);
    expect(converted["$defs"]).toBeUndefined();
    expect(converted["properties"]).toEqual({
      start: { type: "object", properties: { x: { type: "number" } }, required: ["x"] },
    });
    const stripped = stripSchemaForGoogle(raw);
    expect(stripped["$defs"]).toBeUndefined();
    expect(JSON.stringify(stripped)).not.toContain("$ref");
    expect(stripped["properties"]).toEqual({
      start: { type: "object", properties: { x: { type: "number" } }, required: ["x"] },
    });
  });

  test("validates plain JSON Schema tool inputs including hook-rewritten arguments", async () => {
    const { executeToolCalls } = await import("../src/tools/executor.ts");
    let ran = 0;
    const rawTool = {
      name: "calc",
      description: "adds numbers",
      parameters: {
        type: "object",
        properties: { n: { type: "integer", minimum: 1 }, mode: { enum: ["a", "b"] } },
        required: ["n"],
        additionalProperties: false,
      },
      execute: async () => {
        ran++;
        return "ok";
      },
    };
    const [badExtra] = await executeToolCalls({
      toolCalls: [{ id: "c1", name: "calc", arguments: { n: 2, junk: "x" } }],
      tools: { calc: rawTool as never },
    });
    expect(badExtra?.isError).toBe(true);
    expect(String(badExtra?.result)).toContain("unexpected property");

    const [badHook] = await executeToolCalls({
      toolCalls: [{ id: "c2", name: "calc", arguments: { n: 2 } }],
      tools: { calc: rawTool as never },
      hooks: { beforeTool: () => ({ arguments: { n: "DROP" } }) },
    });
    expect(badHook?.isError).toBe(true);
    expect(String(badHook?.result)).toContain("expected integer");
    expect(ran).toBe(0);

    const [good] = await executeToolCalls({
      toolCalls: [{ id: "c3", name: "calc", arguments: { n: 5, mode: "a" } }],
      tools: { calc: rawTool as never },
    });
    expect(good?.isError).toBe(false);
    expect(ran).toBe(1);
  });
});
