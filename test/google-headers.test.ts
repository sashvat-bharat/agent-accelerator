import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { generateDecision, generateEmbedding, generateImage, generateVideo } from "../src/index.ts";
import { getProvider } from "../src/providers/registry.ts";
import { setHome } from "../src/utils/home.ts";
import { recordingFetch, type RecordedCall } from "./helpers.ts";
import pkg from "../package.json";

// Every Google request names its client the way Google's own SDKs do (`User-Agent`, `x-goog-api-client`), keeps the
// caller's headers and sends the key only as a header.

const KEY = "AIza-header-test-0123456789";
const opts = { apiKey: KEY, baseUrl: "https://g.test/v1beta" };
const refused = () => new Response(JSON.stringify({ error: { code: 400, message: "stop here", status: "INVALID_ARGUMENT" } }), { status: 400 });

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "aa-gheaders-"));
  setHome(home);
});
afterEach(() => {
  setHome();
  fs.rmSync(home, { recursive: true, force: true });
});

// The headers of the first request a call made (the reply refuses it, so there is exactly one).
async function firstHeaders(call: (fetch: typeof globalThis.fetch) => Promise<unknown>): Promise<Record<string, string>> {
  const net = recordingFetch(refused);
  await call(net.fn).catch(() => undefined);
  expect(net.calls.length).toBeGreaterThan(0);
  return (net.calls[0] as RecordedCall).headers;
}

// The checks every Google request must pass.
function expectClientHeaders(headers: Record<string, string>): void {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  expect(lower["user-agent"]).toBe(`Agent-Accelerator/${pkg.version}`);
  expect(lower["x-goog-api-client"]).toBe(`agent-accelerator/${pkg.version}`);
  expect(lower["x-goog-api-key"]).toBe(KEY);
  expect(lower["x-trace"]).toBe("mine");
  expect(lower["content-type"]).toBe("application/json");
  expect(lower["x-session-id"]).toBeUndefined(); // Google keeps context through the interaction chain, not headers
}

const headers = { "X-Trace": "mine" };
const chat = { messages: [{ role: "user" as const, content: "hi" }] };

describe("Google requests send the client headers", () => {
  test("chat, whole reply and stream", async () => {
    expectClientHeaders(await firstHeaders((fetch) => getProvider("google").generate("gemini-3.5-flash-lite", chat, { ...opts, headers, fetch, sessionId: "s1" } as never)));
    expectClientHeaders(
      await firstHeaders(async (fetch) => {
        for await (const _ of getProvider("google").stream("gemini-3.5-flash-lite", chat, { ...opts, headers, fetch, sessionId: "s1" } as never)) {
          // why: reading the stream drives the request; its events do not matter here
        }
      })
    );
  });

  test("images, videos, embeddings and decisions", async () => {
    expectClientHeaders(await firstHeaders((fetch) => generateImage({ model: "google/gemini-nano-banana-2.1", prompt: "a cat", ...opts, headers, fetch } as never)));
    expectClientHeaders(await firstHeaders((fetch) => generateVideo({ model: "google/gemini-omni-1.2-flash", prompt: "a marble", ...opts, headers, fetch } as never)));
    expectClientHeaders(await firstHeaders((fetch) => generateEmbedding({ model: "google/gemini-embedding-2", input: "words", ...opts, headers, fetch } as never)));
    expectClientHeaders(
      await firstHeaders((fetch) =>
        generateDecision({ model: "google/gemini-decision-1", input: "help", questions: { upset: { type: "noul", instructions: "Is the customer upset?" } }, ...opts, headers, fetch } as never)
      )
    );
  });

  test("a caller's own content type and client header are kept, not doubled", async () => {
    let sent: Record<string, string> = {}; // the header names exactly as sent (the shared recorder lowercases them)
    const fetch = (async (_url: string, init: RequestInit) => {
      sent = { ...(init.headers as Record<string, string>) };
      return refused();
    }) as unknown as typeof globalThis.fetch;
    const own = { "content-type": "application/json; charset=utf-8", "X-Goog-Api-Client": "my-app/2" };
    await getProvider("google")
      .generate("gemini-3.5-flash-lite", chat, { ...opts, headers: own, fetch } as never)
      .catch(() => undefined);
    const named = (name: string) => Object.entries(sent).filter(([k]) => k.toLowerCase() === name);
    expect(named("content-type")).toEqual([["content-type", "application/json; charset=utf-8"]]);
    expect(named("x-goog-api-client")).toEqual([["X-Goog-Api-Client", "my-app/2"]]);
  });

  test("the request recorded in a reply's raw data lists the headers sent, with the key hidden", async () => {
    const reply = {
      id: "v1_h",
      object: "interaction",
      model: "gemini-3.5-flash-lite",
      status: "completed",
      steps: [{ type: "model_output", content: [{ type: "text", text: "hello" }] }],
      usage: { total_tokens: 3, total_input_tokens: 2, total_output_tokens: 1 },
    };
    const net = recordingFetch(() => new Response(JSON.stringify(reply), { status: 200 }));
    const result = await getProvider("google").generate("gemini-3.5-flash-lite", chat, { ...opts, headers, fetch: net.fn } as never);
    const recorded = Object.fromEntries(Object.entries(result.raw?.request?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    expect(recorded["user-agent"]).toBe(`Agent-Accelerator/${pkg.version}`);
    expect(recorded["x-goog-api-client"]).toBe(`agent-accelerator/${pkg.version}`);
    expect(recorded["x-trace"]).toBe("mine");
    expect(JSON.stringify(recorded)).not.toContain(KEY);
  });

  test("so does the request recorded when a stream starts", async () => {
    const sse = [
      "event: step.start",
      'data: {"index":0,"step":{"type":"model_output"},"event_type":"step.start"}',
      "",
      "event: step.delta",
      'data: {"index":0,"delta":{"text":"Hi","type":"text"},"event_type":"step.delta"}',
      "",
      "event: step.stop",
      'data: {"index":0,"event_type":"step.stop"}',
      "",
      "event: interaction.completed",
      'data: {"interaction":{"id":"v1_hs","status":"completed","usage":{"total_tokens":3,"total_input_tokens":2,"total_output_tokens":1}},"event_type":"interaction.completed"}',
      "",
    ].join("\n");
    const net = recordingFetch(() => new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } }));
    let recorded: Record<string, string> = {};
    for await (const event of getProvider("google").stream("gemini-3.5-flash-lite", chat, { ...opts, headers, fetch: net.fn } as never)) {
      const sent = (event as { raw?: { request?: { headers?: Record<string, string> } } }).raw?.request?.headers;
      if (event.type === "start" && sent) recorded = Object.fromEntries(Object.entries(sent).map(([k, v]) => [k.toLowerCase(), v]));
    }
    expect(recorded["user-agent"]).toBe(`Agent-Accelerator/${pkg.version}`);
    expect(recorded["x-goog-api-client"]).toBe(`agent-accelerator/${pkg.version}`);
    expect(JSON.stringify(recorded)).not.toContain(KEY);
  });
});
