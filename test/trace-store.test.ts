import { describe, it, expect, spyOn } from "bun:test";
import { getSubAgentTraceForSessions, openWorkerTrace, subscribeToSubAgent, type SubAgentTrace } from "../src/agent/delegation.ts";

// The live trace store holds 500 traces (each counted once, not once per id), keeps the ones read last, and a
// subscription made with a display id before its trace exists gets the trace's updates.
const open = (parentSessionId: string, name = "W") => openWorkerTrace({ name, sessionId: `${parentSessionId}-w`, parentSessionId, task: "t" });
const find = (id: string, parentSessionId: string) => getSubAgentTraceForSessions(id, new Set([parentSessionId]));

describe("the live trace store", () => {
  it("holds 500 traces, and the 501st evicts only the oldest", () => {
    const traces = Array.from({ length: 500 }, () => open("store-a"));
    expect(traces.filter((t) => find(t.displayId, "store-a")).length).toBe(500);
    open("store-a");
    expect([find(traces[0]!.trackingId, "store-a"), find(traces[1]!.trackingId, "store-a")?.trackingId]).toEqual([undefined, traces[1]!.trackingId]);
  });

  it("keeps a trace that was just read, through either of its ids", () => {
    const traces = Array.from({ length: 500 }, () => open("store-b"));
    expect(find(traces[0]!.displayId.toUpperCase(), "store-b")?.trackingId).toBe(traces[0]!.trackingId);
    open("store-b");
    expect(find(traces[0]!.trackingId, "store-b")?.trackingId).toBe(traces[0]!.trackingId);
    expect(find(traces[1]!.displayId, "store-b")).toBeUndefined();
  });

  it("sends updates to a subscription made with a display id before the trace existed", () => {
    const uuid = spyOn(crypto, "randomUUID").mockReturnValueOnce("0123abcd-0123-abcd-0123-abcd0123abcd");
    const seen: SubAgentTrace["status"][] = [];
    const off = subscribeToSubAgent("EARLY-0123abcd0123abcd0123abcd0123abcd", (t) => seen.push(t.status));
    try {
      const trace = open("store-c", "EARLY");
      expect(trace.displayId).toBe("EARLY-0123abcd0123abcd0123abcd0123abcd");
      trace.finish({ text: "done" });
      expect(seen).toEqual(["done"]);
    } finally {
      off();
      uuid.mockRestore();
    }
  });
});
