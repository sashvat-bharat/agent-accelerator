import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { executeToolCalls } from "../src/tools/executor.ts";
import { tool } from "../src/tools/tool.ts";
import { toJsonSafe } from "../src/utils/serialization.ts";

describe("serialization and error scrubbing hygiene", () => {
  it("handles invalid Date, URL, RegExp, and custom toJSON()", () => {
    class SecretUser {
      constructor(
        public name: string,
        public passwordHash: string
      ) {}
      toJSON() {
        return { name: this.name };
      }
    }
    const selfJson = {
      a: 1,
      toJSON() {
        return this;
      },
    };
    const out = toJsonSafe({
      badDate: new Date("not-a-date"),
      goodDate: new Date("2026-12-25T00:00:00.000Z"),
      link: new URL("https://example.com/a?b=1"),
      pattern: /abc/gi,
      user: new SecretUser("ada", "hash-secret"),
      selfJson,
    }) as Record<string, unknown>;
    expect(out["badDate"]).toBeNull();
    expect(out["goodDate"]).toBe("2026-12-25T00:00:00.000Z");
    expect(out["link"]).toBe("https://example.com/a?b=1");
    expect(out["pattern"]).toBe("/abc/gi");
    expect(out["user"]).toEqual({ name: "ada" });
    expect((out["selfJson"] as Record<string, unknown>)["a"]).toBe(1);
  });

  it("does not fail a tool returning an invalid Date, and scrubs extra fields inside returned Error objects", async () => {
    const tDate = tool({
      name: "bad_date",
      description: "returns invalid date",
      input: z.object({}),
      execute: async () => ({ when: new Date(NaN) }),
    });
    const tErr = tool({
      name: "err_obj",
      description: "returns an error object",
      input: z.object({}),
      execute: async () => {
        const e = Object.assign(new Error("failed at /home/alice/secret.txt"), {
          path: "/home/alice/private.key",
          url: "postgres://alice:hunter2@db.internal/app",
          cause: { detail: "cannot read /etc/shadow" },
        });
        return { err: e };
      },
    });
    const [rDate, rErr] = await executeToolCalls({
      toolCalls: [
        { id: "c1", name: "bad_date", arguments: {} },
        { id: "c2", name: "err_obj", arguments: {} },
      ],
      tools: { bad_date: tDate, err_obj: tErr },
    });
    expect(rDate?.isError).toBe(false);
    expect(rDate?.result).toEqual({ when: null });
    const text = JSON.stringify(rErr?.result);
    expect(text).not.toContain("/home/alice");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("/etc/shadow");
    expect(text).toContain("[redacted-path]");
    expect(text).toContain("postgres://[redacted]@");
  });
});
