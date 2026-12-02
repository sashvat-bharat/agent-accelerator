import { afterEach, describe, expect, test } from "bun:test";
import { Agent, ValidationError, clearCustomModels, registerModel } from "../src/index.ts";
import { assertModalitiesSupported } from "../src/providers/modalities.ts";
import type { ProviderContext } from "../src/types/message.ts";
import { API_KEY, MODEL, jsonReply, messageObject } from "./anthropic-fixtures.ts";
import { chatReply, recordingFetch } from "./helpers.ts";
import { PNG } from "./video-fixtures.ts";

// How inputs reach the wire: Anthropic's output cap and document types, the audio formats of OpenAI-compatible
// services, and the modality check before the network.

afterEach(() => clearCustomModels());

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const PDF = new TextEncoder().encode("%PDF-1.7\n%fake document\n");

// Runs one prompt with these parts on Anthropic and returns the request body it sent.
async function anthropicBody(parts: unknown[], extra: Record<string, unknown> = {}): Promise<any> {
  const net = recordingFetch(() => jsonReply(messageObject()));
  const agent = new Agent({ model: `anthropic/${MODEL}`, apiKey: API_KEY, fetch: net.fn, runRetries: 0, maxTurns: 1, ...extra });
  await agent.run([{ type: "text", text: "look" }, ...parts] as never);
  return net.calls[0]?.body;
}

describe("Anthropic", () => {
  test("maxOutputTokens: Infinity sends the model's own cap, never max_tokens: null", async () => {
    const body = await anthropicBody([], { maxOutputTokens: Infinity });
    expect(typeof body.max_tokens).toBe("number");
    expect(Number.isFinite(body.max_tokens)).toBe(true);
    expect((await anthropicBody([], { maxOutputTokens: 900.7 })).max_tokens).toBe(900);
  });

  test("a PDF or an image whose type carries parameters is still a PDF or an image", async () => {
    const body = await anthropicBody([
      { type: "file", file: PDF, mimeType: "application/pdf; charset=binary", filename: "a.pdf" },
      { type: "image", image: PNG, mimeType: "image/png; name=x" },
    ]);
    const blocks = body.messages[0].content as Array<{ type: string; source?: { media_type?: string } }>;
    expect(blocks.find((b) => b.type === "document")?.source?.media_type).toBe("application/pdf");
    expect(blocks.find((b) => b.type === "image")?.source?.media_type).toBe("image/png");
  });
});

describe("OpenAI-compatible audio", () => {
  // The audio part of one compat request, or the error before the network.
  async function compatAudio(mimeType: string): Promise<{ format?: string; error?: unknown; calls: number }> {
    const net = recordingFetch(() => chatReply("heard"));
    const agent = new Agent({ model: "acme-audio/m", apiKey: "k", baseUrl: "https://audio.example/v1", fetch: net.fn, runRetries: 0, maxTurns: 1 });
    try {
      await agent.run([{ type: "audio", audio: new Uint8Array(64).fill(5), mimeType }] as never);
    } catch (error) {
      return { error, calls: net.calls.length };
    }
    const part = (net.calls[0]?.body.messages[0].content as Array<{ type: string; input_audio?: { format: string } }>).find(
      (p) => p.type === "input_audio"
    );
    return { format: part?.input_audio?.format, calls: net.calls.length };
  }

  test("WAV and MP3 are sent with their own format", async () => {
    expect((await compatAudio("audio/x-wav")).format).toBe("wav");
    expect((await compatAudio("audio/mpeg")).format).toBe("mp3");
    expect((await compatAudio("audio/mp3; codecs=mp3")).format).toBe("mp3");
  });

  test("OGG, FLAC and M4A are refused before the network instead of being labelled MP3", async () => {
    for (const type of ["audio/ogg", "audio/flac", "audio/m4a"]) {
      const { error, calls } = await compatAudio(type);
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toContain("WAV or MP3");
      expect(calls).toBe(0);
    }
  });
});

describe("the modality check before the network", () => {
  const textOnly = (id: string, input: Array<"text" | "image" | "pdf">) =>
    registerModel({ id, provider: "acme-modal", name: id, contextWindow: 1000, maxOutputTokens: 100, capabilities: {}, modalities: { input, output: ["text"] } });
  const ask = (...parts: unknown[]): ProviderContext => ({ messages: [{ role: "user", content: parts }] } as never);
  const check = (id: string, ctx: ProviderContext) => () => assertModalitiesSupported(ctx, "acme-modal", id);

  test("a text or CSV file needs no document input; a PDF, or a file of unknown type, still does", () => {
    textOnly("no-docs", ["text", "image"]);
    expect(check("no-docs", ask({ type: "file", file: "a,b\n1,2", mimeType: "text/csv" }))).not.toThrow();
    expect(check("no-docs", ask({ type: "file", file: "/tmp/notes.txt" }))).not.toThrow();
    expect(check("no-docs", ask({ type: "file", file: new Uint8Array(8), filename: "table.csv" }))).not.toThrow();
    expect(check("no-docs", ask({ type: "file", file: `data:application/pdf;base64,${b64(PDF)}` }))).toThrow(/unsupported pdf input/);
    expect(check("no-docs", ask({ type: "file", file: PDF }))).toThrow(/unsupported pdf input/);
    expect(check("no-docs", ask({ type: "file", file: "/tmp/report.pdf" }))).toThrow(/unsupported pdf input/);
    expect(check("no-docs", ask({ type: "file", file: new Uint8Array(8).fill(1) }))).toThrow(/unsupported pdf input/);
  });

  test("an image inside a tool result is checked like one in a prompt", () => {
    textOnly("words-only", ["text"]);
    const toolTurn: ProviderContext = {
      messages: [
        { role: "tool", content: [{ type: "tool_result", id: "t1", name: "shot", result: "see image", parts: [{ type: "image", image: b64(PNG) }] }] },
      ],
    } as never;
    expect(check("words-only", toolTurn)).toThrow(/unsupported image input/);
    textOnly("sees", ["text", "image"]);
    expect(check("sees", toolTurn)).not.toThrow();
  });
});
