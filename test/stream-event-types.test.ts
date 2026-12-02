// `StreamEventType` lists exactly the events the SDK sends (docs/reference.md "Stream events"). The checks are at the
// type level: `bun run typecheck` fails when a name is added to the type without being added here, or the other way.
import { describe, it, expect } from "bun:test";
import type { StreamEvent, StreamEventType } from "../src/index.ts";

// Every event the SDK sends, in the order of the reference table.
const SENT = [
  "start",
  "text_delta",
  "thinking_delta",
  "tool_call_complete",
  "tool_start",
  "tool_result",
  "tool_end",
  "subagent_delta",
  "subagent_complete",
  "steer_injected",
  "queued",
  "usage",
  "done",
  "error",
] as const satisfies readonly StreamEventType[];

// True only when the type has no name that SENT lacks.
type Unlisted = Exclude<StreamEventType, (typeof SENT)[number]>;
const nothingUnlisted: [Unlisted] extends [never] ? true : false = true;

// A StreamEvent has no field that the SDK never sets.
type NeverSet = Extract<keyof StreamEvent, "schemaVersion">;
const noUnsetField: [NeverSet] extends [never] ? true : false = true;

describe("StreamEventType", () => {
  it("lists exactly the events the SDK sends", () => {
    expect(nothingUnlisted).toBe(true);
    expect(noUnsetField).toBe(true);
    expect(new Set(SENT).size).toBe(14);
  });
});
