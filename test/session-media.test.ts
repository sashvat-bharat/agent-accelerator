import { describe, it, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, loadSessionDir, saveSessionDir, type AgentConfig } from "../src/index.ts";
import { chatReply, mockFetch } from "./helpers.ts";

// A saved conversation with a picture keeps working: under `fileAccess.roots`, and after its folder moves.

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]);
const PICTURE = [
  { type: "text" as const, text: "look" },
  { type: "image" as const, image: PNG, mimeType: "image/png" },
];

// A scratch folder that is removed afterwards.
async function scratch(fn: (root: string) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "accel-media-"));
  try {
    await fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// An Agent saving session "s1" under `dir`, with a mocked chat endpoint.
function agent(dir: string, fetch: typeof globalThis.fetch, extra: Partial<AgentConfig> = {}): Agent {
  return new Agent({
    model: "groq/test-model",
    apiKey: "k",
    baseUrl: "https://example.test/v1",
    sessionId: "s1",
    persist: { dir },
    fetch,
    ...extra,
  });
}
// The picture reference session.json holds.
const savedRef = (dir: string): string =>
  JSON.parse(fs.readFileSync(path.join(dir, "s1", "session.json"), "utf8")).messages[0].content[1].image;

describe("a restored picture", () => {
  it("is allowed although fileAccess.roots does not include the session folder", () =>
    scratch(async (root) => {
      const dir = path.join(root, "sessions");
      const allowed = path.join(root, "work");
      fs.mkdirSync(allowed);
      const { fn, calls } = mockFetch(() => chatReply("seen"));
      const fileAccess = { roots: [allowed] };
      const first = agent(dir, fn, { fileAccess });
      await first.run(PICTURE);
      await first.close();

      const again = agent(dir, fn, { fileAccess });
      expect((await again.run("and now?")).text).toBe("seen");
      await again.close();
      expect(JSON.stringify(calls.at(-1))).toContain("data:image/png;base64,");
    }));

  it("still refuses a path outside the roots and the session's own media folder", () =>
    scratch(async (root) => {
      const dir = path.join(root, "sessions");
      const secret = path.join(root, "secret.png");
      fs.writeFileSync(secret, PNG);
      const { fn, calls } = mockFetch(() => chatReply("seen"));
      const a = agent(dir, fn, { fileAccess: { roots: [] } });
      const sneaky = path.join(dir, "s1", "media", "..", "..", "..", "secret.png");
      for (const image of [secret, sneaky, path.join(dir, "s1", "session.json")]) {
        await expect(a.run([{ type: "image", image }])).rejects.toThrow("outside the allowed fileAccess roots");
      }
      await a.close();
      expect(calls).toHaveLength(0);
    }));

  it("is saved as a media/ reference again, so the folder can be moved", () =>
    scratch(async (root) => {
      const dir = path.join(root, "sessions");
      const { fn, calls } = mockFetch(() => chatReply("seen"));
      const first = agent(dir, fn);
      await first.run(PICTURE);
      await first.close();
      const second = agent(dir, fn);
      await second.run("and now?");
      await second.close(); // writes a whole snapshot from the restored messages
      expect(savedRef(dir)).toMatch(/^media\/image-h[0-9a-f]{16}\.png$/);

      const moved = path.join(root, "moved");
      fs.renameSync(dir, moved);
      const third = agent(moved, fn);
      expect((await third.run("still there?")).text).toBe("seen");
      await third.close();
      expect(JSON.stringify(calls.at(-1))).toContain("data:image/png;base64,");
    }));

  it("is saved as a media/ reference by saveSessionDir too", () =>
    scratch(async (root) => {
      const { fn } = mockFetch(() => chatReply("seen"));
      const first = agent(path.join(root, "a"), fn);
      await first.run(PICTURE);
      await first.close();

      const loaded = loadSessionDir(path.join(root, "a", "s1"))!;
      const again = new Agent({ model: "groq/test-model", sessionId: "s1" });
      again.context.messages = loaded.session.messages;
      saveSessionDir(path.join(root, "a"), again);
      expect(savedRef(path.join(root, "a"))).toMatch(/^media\/image-h[0-9a-f]{16}\.png$/);
    }));
});
