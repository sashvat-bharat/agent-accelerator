import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { generateVideo } from "../src/video/generate.ts";
import { resumeVideo } from "../src/video/resume.ts";
import { setHome } from "../src/utils/home.ts";
import { setConfigs, SETTING_KEYS } from "../src/config/settings.ts";
import { resetOpenRouterVideosCache, refreshOpenRouterVideoModels } from "../src/models/openrouter-videos.ts";
import { getConcurrencyStatus, setGovernorLimits, withProviderSlot } from "../src/agent/governor.ts";
import { fakeMp4 } from "./video-fixtures.ts";
import { jsonAnswer } from "./helpers.ts";

// A video job holds a `concurrency` slot only while one of its requests is in flight: the waits between polls hold none, so a
// chat call to the same provider is not blocked for the minutes a job takes.
const real = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures", "openrouter-video-models.json"), "utf8"));
const CLIP = fakeMp4(8);
const JOB = "gen-vid-1700000000-abcdefghijABCDEFGH12";
const OR = { model: "openrouter/google/veo-3.1", apiKey: "KEY", baseUrl: "https://or.test/api/v1", pollIntervalMs: 20 };
const GOOGLE = { model: "google/gemini-omni-1.2-flash", apiKey: "KEY", baseUrl: "https://g.test/v1beta", pollIntervalMs: 20 };
const clip = () => new Response(CLIP, { status: 200, headers: { "content-type": "video/mp4" } });
const orJob = (status: string) =>
  jsonAnswer({ id: JOB, status, ...(status === "completed" ? { unsigned_urls: [`/api/v1/videos/${JOB}/content?index=0`], usage: { cost: 1 } } : {}) });
const googleLink = jsonAnswer({
  id: "v1_abc",
  status: "completed",
  steps: [{ type: "model_output", content: [{ type: "video", mime_type: "video/mp4", uri: "https://g.test/v1beta/files/abc-123:download?alt=media" }] }],
  usage: { total_input_tokens: 1, total_output_tokens: 10, total_tokens: 11 },
});
const fileState = (state: string) => jsonAnswer({ name: "files/abc-123", state });

// A fetch that answers in order, records each request with the slots its provider holds while it is in flight, and
// starts a chat call to the same provider while the first status check is in flight; in: each test, out: the order of events.
function scripted(provider: string, answers: Array<() => Response>) {
  const order: string[] = [];
  const held: number[] = [];
  let chat: Promise<void> | undefined;
  let n = 0;
  const fn = (async (url: string, init: RequestInit = {}) => {
    const i = n++;
    order.push(`${init.method ?? "GET"} ${new URL(url).pathname}`);
    held.push(getConcurrencyStatus().byProvider[provider] ?? 0);
    if (i === 1) chat = withProviderSlot(provider, undefined, async () => void order.push("chat"));
    return (answers[i] ?? answers[answers.length - 1]!)();
  }) as unknown as typeof fetch;
  return { fn, order, held, chat: () => chat };
}

let home: string;
beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "aa-vslots-"));
  setHome(home);
  resetOpenRouterVideosCache();
  setConfigs({ values: { catalog_refresh: "on" }, editable: [...SETTING_KEYS] });
  await refreshOpenRouterVideoModels({ fetch: (async () => new Response(JSON.stringify(real), { status: 200 })) as unknown as typeof fetch });
  setGovernorLimits({ perProvider: { openrouter: 1, google: 1 } });
});
afterEach(() => {
  setGovernorLimits(undefined);
  setHome();
  resetOpenRouterVideosCache();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("a video job and the concurrency limit", () => {
  it("OpenRouter: each request holds the slot, and a chat call runs between the polls", async () => {
    const s = scripted("openrouter", [orJob("pending"), orJob("pending"), orJob("pending"), orJob("completed"), clip]);
    const r = await generateVideo({ ...OR, prompt: "A marble", duration: 4, fetch: s.fn });
    await s.chat();
    expect(r.video.bytes.byteLength).toBe(CLIP.byteLength);
    expect(s.held).toEqual([1, 1, 1, 1, 1]); // every request of the job held the one slot while in flight
    // the chat call got the slot as soon as the first status check ended, not after the whole job
    expect(s.order).toEqual([
      "POST /api/v1/videos",
      `GET /api/v1/videos/${JOB}`,
      "chat",
      `GET /api/v1/videos/${JOB}`,
      `GET /api/v1/videos/${JOB}`,
      `GET /api/v1/videos/${JOB}/content`,
    ]);
    expect(getConcurrencyStatus().byProvider["openrouter"]).toBeUndefined();
  });

  it("Google: the create request and each file check and download hold the slot, and a chat call runs between the checks", async () => {
    const s = scripted("google", [googleLink, fileState("PROCESSING"), fileState("PROCESSING"), fileState("ACTIVE"), clip]);
    const r = await generateVideo({ ...GOOGLE, prompt: "A marble", resolution: "4K", duration: 3, fetch: s.fn });
    await s.chat();
    expect(r.video.bytes.byteLength).toBe(CLIP.byteLength);
    expect(s.held).toEqual([1, 1, 1, 1, 1]);
    expect(s.order).toEqual([
      "POST /v1beta/interactions",
      "GET /v1beta/files/abc-123",
      "chat",
      "GET /v1beta/files/abc-123",
      "GET /v1beta/files/abc-123",
      "GET /v1beta/files/abc-123:download",
    ]);
  });

  it("resumeVideo holds the slot the same way, on both providers", async () => {
    const or = scripted("openrouter", [orJob("pending"), orJob("pending"), orJob("completed"), clip]);
    await resumeVideo({ ...OR, jobId: JOB, fetch: or.fn });
    await or.chat();
    expect(or.held).toEqual([1, 1, 1, 1]);
    expect(or.order.indexOf("chat")).toBe(2);
    const g = scripted("google", [googleLink, fileState("PROCESSING"), fileState("ACTIVE"), clip]);
    await resumeVideo({ ...GOOGLE, jobId: "v1_abc", fetch: g.fn });
    await g.chat();
    expect(g.held).toEqual([1, 1, 1, 1]);
    expect(g.order.indexOf("chat")).toBe(2);
  });
});
