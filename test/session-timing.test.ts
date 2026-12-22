import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { Agent } from "../src/agent/agent.ts";
import { tool } from "../src/tools/tool.ts";
import { loadSessionDir, loadSessionFile, sessionDirFor } from "../src/session/store.ts";
import { setHome } from "../src/utils/home.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const tempDirs: string[] = [];
const originalHome = path.join(process.cwd(), ".agent-accel");

function makeTempDir(prefix = "aa-sess-timing-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setHome(originalHome);
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("session timing persistence and replay", () => {
  it("persists run and turn timing in dir mode and restores it across Agent restarts", async () => {
    const home = makeTempDir();
    setHome(home);
    const sessionsDir = path.join(home, "sessions");

    let call = 0;
    const fetchMock = (async () => {
      call++;
      await sleep(15);
      if (call === 1) {
        return new Response(
          JSON.stringify({
            id: "r1",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: '{"x":1}' } }],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          id: `r${call}`,
          choices: [{ message: { role: "assistant", content: `reply ${call}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const echo = tool({
      name: "echo",
      description: "echoes",
      input: z.object({ x: z.number() }),
      execute: async ({ x }) => {
        await sleep(15);
        return { x };
      },
    });

    const a1 = new Agent({
      model: "groq/llama-3.3-70b",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
      sessionId: "sess-dir-1",
      persist: { dir: sessionsDir },
      tools: { echo },
    });

    const r1 = await a1.run("first");
    const r2 = await a1.stream("second").result();
    const originalTimings = a1.timings();
    expect(originalTimings).toHaveLength(2);
    expect(originalTimings[0]).toEqual(r1.timing!);
    expect(originalTimings[1]).toEqual(r2.timing!);
    a1.close();

    // Verify journal.ndjson actually holds timing lines before any snapshot fold.
    const journalPath = path.join(sessionDirFor(sessionsDir, "sess-dir-1"), "journal.ndjson");
    const journalLines = fs.readFileSync(journalPath, "utf8").trim().split("\n");
    const timingLines = journalLines.map((l) => JSON.parse(l) as { t?: string }).filter((r) => r.t === "timing");
    expect(timingLines.length).toBe(3); // 2 turns in r1 + 1 turn in r2

    const loaded = loadSessionDir(sessionDirFor(sessionsDir, "sess-dir-1"));
    expect(loaded?.session.runs).toHaveLength(2);
    expect(loaded?.session.runs?.[0]?.timing?.turns).toHaveLength(2);
    expect(loaded?.session.runs?.[0]?.timing?.turns[0]?.tools[0]?.status).toBe("succeeded");
    expect(loaded?.session.runs?.[1]?.timing?.turns).toHaveLength(1);

    const a2 = new Agent({
      model: "groq/llama-3.3-70b",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
      sessionId: "sess-dir-1",
      persist: { dir: sessionsDir },
      tools: { echo },
    });
    expect(a2.timings()).toEqual(originalTimings);
    a2.close();
  });

  it("persists timing in single-file mode and across importSession", async () => {
    const home = makeTempDir();
    setHome(home);
    const file = path.join(home, "chat.session.json");

    const fetchMock = (async () => {
      await sleep(15);
      return new Response(
        JSON.stringify({
          id: "f1",
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const a1 = new Agent({
      model: "groq/llama-3.3-70b",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
      sessionId: "sess-file-1",
      persist: { file },
    });
    const res = await a1.run("hello");
    const exported = a1.exportSession();
    a1.close();

    const loaded = loadSessionFile(file);
    expect(loaded?.runs?.[0]?.timing).toEqual(res.timing!);

    const a2 = new Agent({
      model: "groq/llama-3.3-70b",
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      fetch: fetchMock,
    });
    a2.importSession(exported);
    expect(a2.timings()).toEqual([res.timing!]);
    a2.close();
  });

  it("preserves completed turn timings in journal.ndjson across a real SIGKILL crash", async () => {
    const home = makeTempDir("aa-kill-timing-");
    const sessionsDir = path.join(home, "sessions");
    const readyFlag = path.join(home, "turn1-done.flag");
    const childScript = path.join(home, "child.ts");
    const srcRoot = path.resolve(import.meta.dir, "..", "src");

    // Child starts a real HTTP server + Agent; Turn 1 runs a tool, Turn 2 hangs waiting for the server until SIGKILL.
    fs.writeFileSync(
      childScript,
      `
import * as fs from "node:fs";
import { z } from "zod";
import { Agent } from ${JSON.stringify(path.join(srcRoot, "agent", "agent.ts"))};
import { tool } from ${JSON.stringify(path.join(srcRoot, "tools", "tool.ts"))};
import { setHome } from ${JSON.stringify(path.join(srcRoot, "utils", "home.ts"))};

setHome(${JSON.stringify(home)});
let reqCount = 0;
const server = Bun.serve({
  port: 0,
  async fetch() {
    reqCount++;
    if (reqCount === 1) {
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify({
        id: "r1",
        choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "tc1", type: "function", function: { name: "ping", arguments: "{}" } }] }, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    fs.writeFileSync(${JSON.stringify(readyFlag)}, "ready");
    await new Promise(() => {}); // hang until SIGKILL
    return new Response("");
  },
});

const ping = tool({
  name: "ping",
  description: "pings",
  input: z.object({}),
  execute: async () => {
    await new Promise((r) => setTimeout(r, 20));
    return "pong";
  },
});

const agent = new Agent({
  model: "groq/llama-3.3-70b",
  apiKey: "k",
  baseUrl: \`http://127.0.0.1:\${server.port}/v1\`,
  sessionId: "crash-timing-1",
  persist: { dir: ${JSON.stringify(sessionsDir)} },
  tools: { ping },
});

await agent.run("go");
`
    );

    const child = Bun.spawn(["bun", childScript], { stdout: "pipe", stderr: "pipe" });
    const deadline = Date.now() + 8_000;
    while (!fs.existsSync(readyFlag) && Date.now() < deadline) {
      await sleep(25);
    }
    expect(fs.existsSync(readyFlag)).toBe(true);
    // Give the coalesced microtask persist a moment to flush Turn 1's timing line to journal.ndjson.
    await sleep(50);
    child.kill("SIGKILL");
    await child.exited;

    const loaded = loadSessionDir(sessionDirFor(sessionsDir, "crash-timing-1"));
    expect(loaded).not.toBeNull();
    expect(loaded?.session.runs).toHaveLength(1);
    expect(loaded?.session.runs?.[0]?.end).toBeUndefined();
    const replayedTiming = loaded?.session.runs?.[0]?.timing;
    expect(replayedTiming).toBeDefined();
    expect(replayedTiming?.turns).toHaveLength(1);
    expect(replayedTiming?.turns[0]?.tools).toHaveLength(1);
    expect(replayedTiming?.turns[0]?.tools[0]?.status).toBe("succeeded");
    expect(replayedTiming?.totalLlmMs).toBeGreaterThanOrEqual(15);
    expect(replayedTiming?.totalToolsMs).toBeGreaterThanOrEqual(15);
  }, 30_000); // the test itself waits up to 8 s for the child process, more than Bun's default 5 s
});
