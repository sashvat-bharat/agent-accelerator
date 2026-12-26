import { describe, it, expect, afterEach } from "bun:test";
import { Agent, type StreamEvent } from "../src/index.ts";
import { redactedHeaders } from "../src/providers/shared.ts";
import { applyCaptureRaw } from "../src/utils/raw-capture.ts";
import { redactUrlSecrets } from "../src/utils/cache.ts";
import { normalizeMediaInput } from "../src/utils/media.ts";
import { RemoteFetchError } from "../src/utils/safe-io.ts";

const ORIGINAL_FETCH = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

describe("header redaction (central deny-list)", () => {
  it("redacts credential-bearing header NAMES beyond Authorization", () => {
    const out = redactedHeaders({
      Authorization: "Bearer abc",
      "x-api-key": "k1",
      "api-key": "k2",
      "cf-aig-authorization": "k3",
      "X-Goog-Api-Key": "k4",
      Cookie: "sid=1",
      "Content-Type": "application/json",
      "x-session-id": "sess-1",
    });
    for (const h of ["Authorization", "x-api-key", "api-key", "cf-aig-authorization", "X-Goog-Api-Key", "Cookie"]) {
      expect(out[h]).toBe("[REDACTED]");
    }
    expect(out["Content-Type"]).toBe("application/json");
    expect(out["x-session-id"]).toBe("sess-1");
  });

  it("redacts credential-looking VALUES but not ordinary words containing 'sk-'", () => {
    const out = redactedHeaders({
      "x-forwarded-note": "token sk-abcdefghij1234",
      "x-weird": "AIzaSyA-1234567890abcdef",
      "X-Title": "Task-Manager",
      "User-Agent": "Disk-Cache/1.0",
    });
    expect(out["x-forwarded-note"]).toBe("[REDACTED]");
    expect(out["x-weird"]).toBe("[REDACTED]");
    expect(out["X-Title"]).toBe("Task-Manager");
    expect(out["User-Agent"]).toBe("Disk-Cache/1.0");
  });
});

describe("more secret names, and secrets in a captured URL", () => {
  it("redacts auth, password and passwd headers", () => {
    const out = redactedHeaders({ "x-auth": "a", "Proxy-Authorization": "b", "x-password": "c", passwd: "d", "x-request-id": "r1" });
    expect(out).toEqual({ "x-auth": "[REDACTED]", "Proxy-Authorization": "[REDACTED]", "x-password": "[REDACTED]", passwd: "[REDACTED]", "x-request-id": "r1" });
  });

  const withUrl = (url: string, badFrames?: number) => ({
    request: { url, method: "POST", headers: {}, body: {} },
    response: { status: 200, statusText: "OK", headers: {}, body: {}, ...(badFrames !== undefined ? { badFrames } : {}) },
  });

  it("redacts credentials and secret query values in the request URL, in every mode", () => {
    const url = "https://user:pw@gw.test/v1/chat?api-version=2024-01&api-key=K1&access_token=T2&client_secret=S3&auth=A4&q=sk-abcdefghij1234&%61uth=A5&model=m#frag";
    const expected = "https://[REDACTED]@gw.test/v1/chat?api-version=2024-01&api-key=[REDACTED]&access_token=[REDACTED]&client_secret=[REDACTED]&auth=[REDACTED]&q=[REDACTED]&%61uth=[REDACTED]&model=m#frag";
    for (const mode of [undefined, "redacted", true, false] as const) {
      expect(applyCaptureRaw(withUrl(url) as any, mode)!.request.url).toBe(expected);
    }
    const plain = withUrl("https://x.test/v1/chat?stream=true");
    expect(applyCaptureRaw(plain as any, true)).toBe(plain as any); // nothing to redact: the record itself
  });

  it("redacts passwords containing @ in URLs, media fetch errors, and RemoteFetchError context", async () => {
    expect(redactUrlSecrets("https://user:p@ss@host.example/file?token=SECRET123#frag")).toBe(
      "https://[REDACTED]@host.example/file?token=[REDACTED]#frag"
    );
    expect(redactUrlSecrets("https://host.example/p?email=a@b.com&api_key=K1")).toBe(
      "https://host.example/p?email=a@b.com&api_key=[REDACTED]"
    );

    const badUrl = "https://user:p@ss@8.8.8.8/img.png?access_token=TOK123";
    const mediaErr = await normalizeMediaInput(badUrl, undefined, {
      fetch: (async () => new Response("nope", { status: 404, statusText: "Not Found" })) as unknown as typeof fetch,
    }).catch((e: unknown) => e);
    expect(mediaErr).toBeInstanceOf(Error);
    expect(String((mediaErr as Error).message)).not.toContain("p@ss");
    expect(String((mediaErr as Error).message)).not.toContain("TOK123");
    expect(String((mediaErr as Error).message)).toContain("[REDACTED]");

    const rfe = new RemoteFetchError("blocked", "blocked", "https://user:p@ss@127.0.0.1/x?token=SEC");
    expect(rfe.context).toEqual({ url: "https://[REDACTED]@127.0.0.1/x?token=[REDACTED]" });
  });

  it("keeps the count of unreadable stream frames in the redacted capture", () => {
    expect(applyCaptureRaw(withUrl("https://x.test", 3) as any, "redacted")!.response?.badFrames).toBe(3);
    expect(applyCaptureRaw(withUrl("https://x.test") as any, "redacted")!.response).not.toHaveProperty("badFrames");
  });
});

describe("captureRaw policy", () => {
  const raw = {
    request: {
      url: "https://x.test/v1/chat",
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "[REDACTED]" },
      body: { model: "m", messages: [{ role: "user", content: "TOP SECRET PROMPT" }], tools: [{ type: "function", function: { name: "lookup" } }], stream: true },
    },
    response: { status: 200, statusText: "OK", headers: { "x-id": "1" }, body: { id: "resp_1", status: "completed", output: "TOP SECRET ANSWER" } },
  };

  it("redacted (default): keeps shape, drops content", () => {
    const out = applyCaptureRaw(raw as any, undefined)!;
    const text = JSON.stringify(out);
    expect(text).not.toContain("TOP SECRET");
    expect(out.request.url).toBe("https://x.test/v1/chat");
    expect(out.request.body).toMatchObject({ redacted: true, model: "m", items: 1, tools: ["lookup"], stream: true });
    expect(out.response?.status).toBe(200);
    expect(out.response?.body).toMatchObject({ redacted: true, id: "resp_1", status: "completed" });
  });

  it("true keeps everything; false keeps only url/method/status", () => {
    expect(applyCaptureRaw(raw as any, true)).toBe(raw as any);
    const min = applyCaptureRaw(raw as any, false)!;
    expect(min.request.body).toBeNull();
    expect(min.request.headers).toEqual({});
    expect(min.response?.body).toBeNull();
    expect(min.response?.status).toBe(200);
  });
});

describe("AgentResponse.raw end to end", () => {
  const interaction = {
    id: "v1_r",
    object: "interaction",
    status: "completed",
    steps: [{ type: "model_output", content: [{ type: "text", text: "TOP SECRET ANSWER" }] }],
    usage: { total_tokens: 3, total_input_tokens: 1, total_output_tokens: 2 },
  };
  const fetchOk = (async () => new Response(JSON.stringify(interaction), { status: 200 })) as unknown as typeof fetch;

  it("default response.raw carries no prompt or answer text", async () => {
    const res = await new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", fetch: fetchOk }).run("TOP SECRET PROMPT");
    expect(res.text).toBe("TOP SECRET ANSWER");
    const json = JSON.stringify(res.toJSON().raw);
    expect(json).not.toContain("TOP SECRET PROMPT");
    expect(json).not.toContain("TOP SECRET ANSWER");
    expect(res.raw.request.body).toMatchObject({ redacted: true, model: "gemini-3.5-flash-lite" });
  });

  it("captureRaw: true restores full bodies for debugging", async () => {
    const res = await new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", fetch: fetchOk, captureRaw: true }).run("TOP SECRET PROMPT");
    expect(JSON.stringify(res.raw.request.body)).toContain("TOP SECRET PROMPT");
  });

  it("the streamed `start` event is redacted by the same policy", async () => {
    const sse = (e: object) => `data: ${JSON.stringify(e)}\n\n`;
    const body = sse({ event_type: "step.delta", index: 0, delta: { type: "text", text: "hi" } }) + sse({ event_type: "interaction.completed", interaction: { id: "v1_s", status: "completed", usage: { total_tokens: 3, total_input_tokens: 1, total_output_tokens: 2 } } });
    const fn = (async () => new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } })) as unknown as typeof fetch;
    const stream = new Agent({ model: "google/gemini-3.5-flash-lite", apiKey: "k", fetch: fn }).stream("TOP SECRET PROMPT");
    const events: StreamEvent[] = [];
    for await (const e of stream) events.push(e);
    const start = events.find((e) => e.type === "start");
    expect(start?.raw).toBeDefined();
    expect(JSON.stringify(start!.raw)).not.toContain("TOP SECRET PROMPT");
  });
});
