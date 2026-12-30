/**
 * Append-only step log for a persisted session (dir mode). `session.json` stays the snapshot; every step after it
 * adds ONE short line to `journal.ndjson` instead of rewriting the whole file, so a long chat costs the same per step
 * as a short one. When history changes any other way (rollback, repair, reset, import) or the journal grows past a
 * limit, a fresh snapshot replaces both. The snapshot carries an `epoch` id and the journal header repeats it, so a
 * journal left over from before a snapshot is ignored on load (see `replayJournal` in `store.ts`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { Message, ContentPart } from "../types/message.ts";
import { writeFileDurable } from "../utils/durable.ts";
import { saveSubAgentTracesToDir } from "./subagents.ts";
import {
  JOURNAL_FILE,
  buildSessionData,
  buildSessionMeta,
  embeddedMedia,
  mediaFileName,
  ownMediaRef,
  quarantineIfCorrupt,
  quarantineJournalIfCorrupt,
  serializeSession,
  stripRedundantRawArguments,
  type SessionAgentLike,
  type SessionPending,
  type SessionPendingPrompt,
  type SessionToolRecord,
} from "./store.ts";

/** A journal past this many lines is folded into a fresh snapshot. */
const MAX_JOURNAL_LINES = 500;
/** A journal past this many bytes is folded into a fresh snapshot. */
const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;

const EMPTY_PENDING = JSON.stringify({ steer: [], queue: [] });

// One `tool` journal line; the result is saved as given (tool results are JSON-safe by the time the executor returns them); in: a finished tool call, out: the journal.
function toolLine(t: SessionToolRecord): string {
  return JSON.stringify({
    t: "tool",
    call: t.id,
    name: t.name,
    result: t.result,
    ...(t.isError ? { isError: true } : {}),
    ...(t.stopped ? { stopped: true } : {}),
    ...(t.parts && t.parts.length > 0 ? { parts: t.parts } : {}),
  });
}

/** The name of a media file the journal writes: `<kind>-h<16 hex of the sha256>.<ext>` (content-addressed). */
const HASHED_MEDIA = /(?:image|audio|video|file)-h[0-9a-f]{16}\.[a-z0-9]{1,5}/g;

/** Persists one session folder (`sessions/<id>/`) step by step. */
export class SessionJournal {
  /** Epoch of the snapshot the journal belongs to; unset until the first snapshot (and after a failed append). */
  private epoch: string | undefined;
  /** The messages on disk, in order: each must still be the same object at its place for an append to be enough. */
  private synced: Message[] = [];
  private lines = 0;
  private bytes = 0;
  /** JSON of the last written non-message state (config, system prompt, worker traces). */
  private meta = "";
  /** How many run marks are on disk, and the last one. */
  private runCount = 0;
  private lastRun: unknown;
  /** JSON of the last journaled waiting prompts. */
  private pending = EMPTY_PENDING;
  /** JSON of the last journaled spending totals. */
  private usage = "";
  /** JSON of the last journaled fixed-worker spending tree. */
  private fixed = "";
  /** Run ids whose ending is on disk. */
  private readonly endsOnDisk = new Set<string>();
  /** Per-run map of turn number -> last turn timing reference already written to disk. */
  private readonly timingsOnDisk = new Map<string, Map<number, unknown>>();
  /** Run id -> the `work` of its timing as last written (JSON): a piece of work that ends later changes the `work` of its earlier runs. */
  private readonly workOnDisk = new Map<string, string>();
  /** How many of the current run's finished tool results are on disk, and the last one. */
  private toolCount = 0;
  private lastTool: unknown;
  /** Disk form of each message already prepared (media replaced by `media/` files, redundant raw arguments dropped). */
  private onDisk = new WeakMap<Message, Message>();
  /** Same for waiting prompts made of content parts. */
  private promptOnDisk = new WeakMap<ContentPart[], ContentPart[]>();

  constructor(readonly dir: string) {}

  // Brings the folder up to date with the agent: appends new messages and changed state, or writes a fresh snapshot when history changed another way; in: Agent.doPersist after every step, out: files in this.dir.
  sync(agent: SessionAgentLike): void {
    const messages = agent.context.messages;
    const runs = agent.runMarks ?? [];
    const grew =
      this.epoch !== undefined &&
      this.keptOnDisk(messages) &&
      runs.length >= this.runCount &&
      (this.runCount === 0 || runs[this.runCount - 1] === this.lastRun);
    if (!grew) {
      this.snapshot(agent);
      return;
    }
    const records: string[] = [];
    for (let i = this.synced.length; i < messages.length; i++)
      records.push(JSON.stringify({ t: "msg", i, m: this.toDisk(messages[i]!) }));
    for (let r = this.runCount; r < runs.length; r++)
      records.push(JSON.stringify({ t: "run", id: runs[r]!.id, i: runs[r]!.i, at: runs[r]!.at }));
    for (const mark of runs) {
      const turns = mark.timing?.turns ?? [];
      const sent = this.timingsOnDisk.get(mark.id);
      for (const turn of turns) {
        if (sent?.get(turn.turn) !== turn) {
          records.push(JSON.stringify({ t: "timing", id: mark.id, turn }));
        }
      }
    }
    for (const mark of runs) {
      const work = mark.timing?.work;
      if (work && this.endsOnDisk.has(mark.id) && this.workOnDisk.get(mark.id) !== JSON.stringify(work)) {
        records.push(JSON.stringify({ t: "work", id: mark.id, w: work })); // the end line has the older figure
      }
    }
    for (const mark of runs) {
      if (mark.end && !this.endsOnDisk.has(mark.id)) {
        records.push(
          JSON.stringify({
            t: "end",
            id: mark.id,
            status: mark.end,
            ...(mark.timing ? { timing: mark.timing } : {}),
          })
        );
      }
    }
    const tools = agent.toolRecords ?? [];
    const firstNewTool = this.toolCount > 0 && tools[this.toolCount - 1] === this.lastTool ? this.toolCount : 0; // a new run starts the list over
    for (let k = firstNewTool; k < tools.length; k++) records.push(toolLine(tools[k]!));
    const meta = this.metaOf(agent);
    if (meta !== this.meta) records.push(`{"t":"meta","m":${meta}}`);
    const pending = this.pendingOf(agent);
    if (pending !== this.pending) records.push(`{"t":"pending","p":${pending}}`);
    const usage = this.usageOf(agent);
    if (usage !== this.usage) records.push(`{"t":"usage","u":${usage}}`);
    const fixed = this.fixedOf(agent);
    if (fixed !== this.fixed) records.push(`{"t":"fixed","u":${fixed}}`);
    if (records.length === 0) return;
    const text = records.join("\n") + "\n";
    try {
      const fd = fs.openSync(path.join(this.dir, JOURNAL_FILE), "a", 0o600);
      try {
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      this.epoch = undefined; // a half-written line may be on disk: the next sync starts over with a snapshot
      throw err;
    }
    for (const m of messages.slice(this.synced.length)) this.synced.push(m);
    this.meta = meta;
    this.runCount = runs.length;
    this.lastRun = runs[runs.length - 1];
    this.pending = pending;
    this.usage = usage;
    this.fixed = fixed;
    this.toolCount = tools.length;
    this.lastTool = tools[tools.length - 1];
    for (const mark of runs) {
      if (mark.timing?.turns.length) {
        const sent = new Map<number, unknown>();
        for (const turn of mark.timing.turns) sent.set(turn.turn, turn);
        this.timingsOnDisk.set(mark.id, sent);
      }
      if (mark.end) this.endsOnDisk.add(mark.id);
      if (mark.timing?.work) this.workOnDisk.set(mark.id, JSON.stringify(mark.timing.work));
    }
    this.lines += records.length;
    this.bytes += text.length;
    if (this.lines >= MAX_JOURNAL_LINES || this.bytes >= MAX_JOURNAL_BYTES) this.snapshot(agent);
  }

  // Writes `session.json` (new epoch, carrying waiting prompts and finished tool results so a crash before the journal is replaced never drops them) and then restarts the journal under that epoch; in: sync, out: both files.
  private snapshot(agent: SessionAgentLike): void {
    const messages = agent.context.messages;
    const epoch = randomUUID();
    const target = path.join(this.dir, "session.json");
    if (this.epoch === undefined) {
      quarantineIfCorrupt(target);
      quarantineJournalIfCorrupt(path.join(this.dir, JOURNAL_FILE));
    }
    const pending = this.pendingOf(agent);
    const tools = agent.toolRecords ?? [];
    saveSubAgentTracesToDir(this.dir, agent.subagentTraces);
    const data = buildSessionData(
      { ...agent, context: { ...agent.context, messages: messages.map((m) => this.toDisk(m)) } },
      null,
      { includeSubagents: false }
    );
    const text =
      serializeSession({
        ...data,
        epoch,
        ...(pending === EMPTY_PENDING ? {} : { pending: JSON.parse(pending) as SessionPending }),
        ...(tools.length > 0 ? { tools: tools.map((t) => ({ ...t })) } : {}),
      }) + "\n";
    writeFileDurable(target, text);
    const header = JSON.stringify({ t: "base", e: epoch }) + "\n";
    writeFileDurable(path.join(this.dir, JOURNAL_FILE), header, { backup: false });
    this.removeUnusedMedia(text + header); // never before session.json is replaced: a crash then loads the old one, which may name them
    this.epoch = epoch;
    this.pending = pending;
    this.usage = this.usageOf(agent); // the snapshot holds it
    this.fixed = this.fixedOf(agent); // and this
    this.runs(agent);
    this.synced = messages.slice();
    this.lines = 0;
    this.toolCount = tools.length;
    this.lastTool = tools[tools.length - 1];
    this.endsOnDisk.clear();
    this.timingsOnDisk.clear();
    this.workOnDisk.clear();
    for (const mark of agent.runMarks ?? []) {
      if (mark.timing?.turns.length) {
        const sent = new Map<number, unknown>();
        for (const turn of mark.timing.turns) sent.set(turn.turn, turn);
        this.timingsOnDisk.set(mark.id, sent);
      }
      if (mark.end) this.endsOnDisk.add(mark.id); // the snapshot holds them
      if (mark.timing?.work) this.workOnDisk.set(mark.id, JSON.stringify(mark.timing.work));
    }
    this.bytes = 0;
    this.meta = this.metaOf(agent);
  }

  // True when every message on disk is still the same object at its place (only new ones were added): an edit, a reorder or a replaced list shows here even when the length stays; in: sync, out: whether appending is enough.
  private keptOnDisk(messages: Message[]): boolean {
    if (messages.length < this.synced.length) return false;
    for (let i = 0; i < this.synced.length; i++) if (messages[i] !== this.synced[i]) return false;
    return true;
  }

  // Deletes the journal's own media files that the state just written no longer names (pictures of messages that a reset, a rollback, an import or an edit removed), keeping any file whose name appears in it, whatever the path form; the numbered files of saves before 1.7.5 are left alone; in: snapshot, with the new session.json and journal header, out: files removed from media/.
  private removeUnusedMedia(written: string): void {
    const mediaDir = path.join(this.dir, "media");
    let files: string[];
    try {
      files = fs.readdirSync(mediaDir);
    } catch {
      return; // no media folder: nothing to remove
    }
    const named = new Set(written.match(HASHED_MEDIA) ?? []);
    let removed = false;
    for (const f of files) {
      const own = f.match(HASHED_MEDIA);
      if (own?.[0] !== f || named.has(f)) continue;
      try {
        fs.unlinkSync(path.join(mediaDir, f));
        removed = true;
      } catch {
        // why: a file that cannot be removed is only wasted space; the next snapshot tries again.
      }
    }
    // A remembered disk form may name a removed file (a message taken out and put back): the next write checks again.
    if (removed) {
      this.onDisk = new WeakMap();
      this.promptOnDisk = new WeakMap();
    }
  }

  // Remembers which run marks the snapshot already holds; in: snapshot, out: the next sync's "which marks are new".
  private runs(agent: SessionAgentLike): void {
    const runs = agent.runMarks ?? [];
    this.runCount = runs.length;
    this.lastRun = runs[runs.length - 1];
  }

  // JSON of the waiting prompts with media moved to files; in: the agent's steer inbox + follow-up queue, out: change detection + the `pending` record.
  private pendingOf(agent: SessionAgentLike): string {
    const waiting = agent.pendingPrompts?.();
    if (!waiting || waiting.steer.length + waiting.queue.length === 0) return EMPTY_PENDING;
    const parts = (prompt: ContentPart[]): ContentPart[] => {
      let disk = this.promptOnDisk.get(prompt);
      if (!disk)
        this.promptOnDisk.set(prompt, (disk = this.toDisk({ role: "user", content: prompt }).content as ContentPart[]));
      return disk;
    };
    const slim = (list: SessionPendingPrompt[]): SessionPendingPrompt[] =>
      list.map((w) => ({ ...w, prompt: typeof w.prompt === "string" ? w.prompt : parts(w.prompt) }));
    return JSON.stringify({ steer: slim(waiting.steer), queue: slim(waiting.queue) } satisfies SessionPending);
  }

  // JSON of the agent's spending totals (`null` before its first model call); in: the live agent, out: change detection + the `usage` record.
  private usageOf(agent: SessionAgentLike): string {
    return agent.usageTotals && agent.usageTotals.turns > 0 ? JSON.stringify(agent.usageTotals) : "null";
  }

  // JSON of the spending of the agent's fixed workers (`null` when there is none); in: the live agent, out: change detection + the `fixed` record, written only when it changes so a long tree is not repeated every turn.
  private fixedOf(agent: SessionAgentLike): string {
    const nodes = agent.fixedUsage?.() ?? [];
    return nodes.length > 0 ? JSON.stringify(nodes) : "null";
  }

  // JSON of everything in the snapshot that is not a message, identity, totals, runs, usage, fixedUsage or per-file subagent traces; in: the live agent, out: change detection + the `meta` record.
  private metaOf(agent: SessionAgentLike): string {
    saveSubAgentTracesToDir(this.dir, agent.subagentTraces);
    return JSON.stringify(buildSessionMeta(agent, { includeSubagents: false }));
  }

  // The form of a message that goes to disk: embedded media written once as `media/<kind>-h<hash>.<ext>` (content-addressed, never renumbered; unreferenced files are removed by snapshot cleanup), redundant raw arguments dropped; in: a live message, out: journal lines and snapshots.
  private toDisk(message: Message): Message {
    const known = this.onDisk.get(message);
    if (known) return known;
    const slim = stripRedundantRawArguments([message])[0]!;
    let out = slim;
    if (Array.isArray(slim.content)) {
      let changed = false;
      const content = (slim.content as ContentPart[]).map((part) => {
        const found = embeddedMedia(part);
        if (!found) {
          const own = ownMediaRef(part, this.dir);
          if (!own) return part;
          changed = true;
          return { ...part, [own.key]: own.ref } as ContentPart;
        }
        const file = mediaFileName(found);
        const dest = path.join(this.dir, "media", file);
        if (!fs.existsSync(dest)) writeFileDurable(dest, found.bytes, { backup: false });
        changed = true;
        return {
          ...part,
          [found.key]: `media/${file}`,
          ...(found.mimeType ? { mimeType: found.mimeType } : {}),
        } as ContentPart;
      });
      if (changed) out = { ...slim, content };
    }
    this.onDisk.set(message, out);
    return out;
  }
}
