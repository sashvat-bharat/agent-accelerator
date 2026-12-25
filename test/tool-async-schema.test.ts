import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { executeToolCalls } from "../src/tools/executor.ts";
import { tool } from "../src/tools/tool.ts";

describe("async Zod input validation", () => {
  it("runs async refine and transform schemas via safeParseAsync", async () => {
    const t = tool({
      name: "async_check",
      description: "checks asynchronously",
      input: z.object({
        name: z
          .string()
          .refine(async (v) => v !== "banned", "name is banned")
          .transform(async (v) => v.toUpperCase()),
      }),
      execute: async ({ name }) => name,
    });
    const [ok, bad] = await executeToolCalls({
      toolCalls: [
        { id: "c1", name: "async_check", arguments: { name: "ada" } },
        { id: "c2", name: "async_check", arguments: { name: "banned" } },
      ],
      tools: { async_check: t },
    });
    expect(ok?.isError).toBe(false);
    expect(ok?.result).toBe("ADA");
    expect(bad?.isError).toBe(true);
    expect(String(bad?.result)).toContain("name is banned");
  });
});
