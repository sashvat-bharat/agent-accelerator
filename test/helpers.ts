// Shared fixtures for the mocked-fetch tests: SSE frames, JSON and chat replies, a `fetch` stub that records request
// bodies, a `fetch` stub that records whole calls and answers from a queue, a one-shot JSON `fetch` stub, and a capture of
// the `provider_warning` bus events. Tests import what they need from here.
import { telemetryBus } from "../src/telemetry.ts";

/** One server-sent-events frame carrying `o` as JSON. */
export const sseFrame = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`;

/** A streaming response made of the given SSE text. */
export const sseResponse = (body: string): Response =>
  new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });

/** An OpenAI-compatible chat completion that answers `text` and stops, with a small usage block. */
export const chatReply = (text = "Brief done."): Response =>
  new Response(
    JSON.stringify({
      id: "c",
      choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200 }
  );

/** A `fetch` stub that parses each JSON request body, records it in `calls` and answers with `handler(callNumber, body)`. */
export function mockFetch(handler: (n: number, body: any) => Response | Promise<Response>) {
  const calls: any[] = [];
  const fn = (async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    return handler(calls.length, body);
  }) as unknown as typeof fetch;
  return { fn, calls };
}

/** Replaces the global `fetch` with a stub answering every call with `body` as JSON (a string is sent as is). */
export function mockFetchOnce(body: unknown, init?: { status?: number; headers?: Record<string, string> }): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  (globalThis as any).fetch = async (_url: unknown, _req: unknown) =>
    new Response(text, {
      status: init?.status ?? 200,
      statusText: init?.status === 400 ? "Bad Request" : "OK",
      headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    });
}

/** Collects the message of every `provider_warning` event on the telemetry bus until `restore()` is called. */
export function captureWarnings(): { messages: string[]; restore: () => void } {
  const messages: string[] = [];
  const restore = telemetryBus.onEvent((e) => {
    if (e.code === "provider_warning") messages.push(e.message);
  });
  return { messages, restore };
}

/** One request recorded by `recordingFetch`: its URL, method, lower-case headers and JSON body (undefined when there is none). */
export type RecordedCall = { url: string; method: string; headers: Record<string, string>; body: any };

/** A fetch that records every call and answers from a queue of handlers (the last one repeats); returns the fetch and the recorded calls. */
export function recordingFetch(...answers: Array<(c: RecordedCall) => Response>): { fn: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fn = (async (url: string, init: RequestInit = {}) => {
    const call: RecordedCall = {
      url: String(url),
      method: init.method ?? "GET",
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (!answer) throw new Error("recordingFetch needs at least one answer");
    return answer(call);
  }) as unknown as typeof fetch;
  return { fn, calls };
}

/** An answer for `recordingFetch`: `body` as JSON with this status. */
export const jsonAnswer = (body: unknown, status = 200) => () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
