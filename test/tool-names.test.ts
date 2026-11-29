import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { Agent, tool, fauxProvider, ConfigError } from "../src/index.ts";
import { assertValidToolName } from "../src/tools/tool.ts";

const echo = tool({ description: "echo", input: z.object({}), execute: async () => "ECHO-RAN" });

// The model asks for `name`, then answers; returns what the run recorded for that one call.
async function callByName(name: string) {
  const faux = fauxProvider([{ toolCalls: [{ name, arguments: {} }] }, "done"]);
  const res = await new Agent({ ...faux.config, tools: { echo }, runRetries: 0 }).run("go");
  return res.toolResults[0]!;
}

describe("a tool name the model chooses is looked up among the agent's own tools", () => {
  for (const name of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__", "isPrototypeOf"]) {
    it(`"${name}" is an unknown tool, not an inherited member of Object`, async () => {
      const r = await callByName(name);
      expect(r.isError).toBe(true);
      expect(String(r.result)).toContain("not found");
      expect(String(r.result)).not.toContain("execute is not a function");
    });
  }

  it("a real tool is still found, and a near miss still gets a suggestion", async () => {
    expect(String((await callByName("echo")).result)).toBe("ECHO-RAN");
    expect(String((await callByName("Echo")).result)).toBe("ECHO-RAN"); // case-insensitive
    expect(String((await callByName("ecoh")).result)).toContain("Did you mean 'echo'");
  });

  it("a tool may be called `constructor`: its own entry wins over the inherited one", async () => {
    const own = tool({ description: "own", input: z.object({}), execute: async () => "OWN-RAN" });
    const faux = fauxProvider([{ toolCalls: [{ name: "constructor", arguments: {} }] }, "done"]);
    const res = await new Agent({ ...faux.config, tools: { constructor: own }, runRetries: 0 }).run("go");
    expect(String(res.toolResults[0]!.result)).toBe("OWN-RAN");
  });
});

describe("tool names that cannot be registered", () => {
  it("`__proto__` is refused (it would set the prototype of the tool list, not add a tool)", () => {
    expect(() => assertValidToolName("__proto__")).toThrow(ConfigError);
    expect(() => tool({ name: "__proto__", description: "x", input: z.object({}), execute: async () => "" })).toThrow(
      /__proto__/
    );
  });

  // The message of the error a constructor throws, or "built" when it does not throw.
  const build = (config: Record<string, unknown>): string => {
    try {
      new Agent({ model: "groq/m", apiKey: "k", baseUrl: "https://x.test/v1", ...config });
      return "built";
    } catch (e) {
      return e instanceof ConfigError ? e.message : `not a ConfigError: ${String(e)}`;
    }
  };

  it("a record key used as the name is checked when the agent is created", () => {
    for (const key of ["bad.name!", "my tool", "x".repeat(65), "__proto__"]) {
      expect(build({ tools: { [key]: echo } })).toContain(`Invalid tool name "${key}"`);
    }
  });

  it("the worker tool pool and a list of plain tool objects are checked the same way", () => {
    const plain = { name: "bad name", description: "d", input: z.object({}), execute: async () => "" };
    expect(build({ dynamicSubagents: { model: "groq/w", tools: { "bad.name!": echo } } })).toContain('Invalid tool name "bad.name!"');
    expect(build({ tools: [plain] })).toContain('Invalid tool name "bad name"');
    expect(build({ tools: { ok: plain } })).toContain('Invalid tool name "bad name"');
  });

  it("a key is free when the tool has its own valid name: the model sees that name", () => {
    const named = tool({ name: "get_status", description: "d", input: z.object({}), execute: async () => "" });
    expect(build({ tools: { "status tool": named, echo } })).toBe("built");
  });

  it("ordinary names, including ones that look like built-ins, are still fine", () => {
    for (const ok of ["constructor", "toString", "get_status", "a-b", "__init__"]) {
      expect(() => assertValidToolName(ok)).not.toThrow();
    }
  });
});
