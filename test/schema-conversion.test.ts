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
    expect(make(z.object({ when: z.date() }))).toThrow(/of `output` cannot be converted.*Date cannot be represented/);
    expect(make({ name: "dates", schema: z.array(z.date()) })).toThrow(/of `output.schema` cannot be converted/);
    expect(make(z.union([z.string(), z.bigint()]))).toThrow(/BigInt cannot be represented/);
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
});
