import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beatHeldLocks, lockFolder, setLockTiming, unlockFolder } from "../src/utils/durable.ts";
import { ConfigError } from "../src/types/errors.ts";

// A folder lock carries a heartbeat (its file's modification time, refreshed while held). A lock whose heartbeat
// stopped is taken over from any machine; a lock from before heartbeats keeps the old rules.

const roots: string[] = [];
const held: string[] = [];
const children: Array<{ kill: (signal?: NodeJS.Signals | number) => void }> = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "accel-beat-"));
  roots.push(d);
  return d;
};
afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  for (const d of held.splice(0)) unlockFolder(d);
  setLockTiming();
  while (roots.length) fs.rmSync(roots.pop() as string, { recursive: true, force: true });
});

const lockOf = (dir: string): string => path.join(dir, ".lock");
const owner = (dir: string): Record<string, unknown> => JSON.parse(fs.readFileSync(lockOf(dir), "utf8"));
// Writes a lock as another process would, with its heartbeat `ageMs` old.
function foreignLock(dir: string, fields: Record<string, unknown>, ageMs: number): void {
  fs.writeFileSync(lockOf(dir), JSON.stringify({ startedAt: "earlier", ...fields }));
  const then = new Date(Date.now() - ageMs);
  fs.utimesSync(lockOf(dir), then, then);
}
// Takes the lock of `dir` in this process, and lets it go after the test.
function take(dir: string): void {
  lockFolder(dir);
  held.push(dir);
}
const ageOf = (dir: string): number => Date.now() - fs.statSync(lockOf(dir)).mtimeMs;
const MINUTES = 60_000;

describe("the heartbeat", () => {
  test("a held lock says it beats, and its time is refreshed while held", async () => {
    setLockTiming({ heartbeatMs: 20 });
    const dir = tmp();
    take(dir);
    expect(owner(dir).heartbeatMs).toBe(10_000);
    const old = new Date(Date.now() - 10 * MINUTES);
    fs.utimesSync(lockOf(dir), old, old);
    await Bun.sleep(120);
    expect(ageOf(dir)).toBeLessThan(5_000);
  });

  test("a beat never replaces a lock another process took over: it only touches its time", () => {
    const dir = tmp();
    take(dir);
    foreignLock(dir, { pid: 4242, host: "elsewhere", heartbeatMs: 10_000 }, 10 * MINUTES);
    beatHeldLocks();
    expect(owner(dir)).toMatchObject({ pid: 4242, host: "elsewhere" });
    expect(ageOf(dir)).toBeLessThan(5_000);
  });
});

describe("taking over", () => {
  test("a lock from another machine is taken over once its heartbeat is over 120 s old, and refused before", () => {
    const fresh = tmp();
    foreignLock(fresh, { pid: 7, host: "other-machine", heartbeatMs: 10_000 }, 30_000);
    let error: unknown;
    try {
      lockFolder(fresh);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toMatch(/locked by host "other-machine".*once its heartbeat stops for 120 s \(about 9\d s from now\)/);

    const silent = tmp();
    foreignLock(silent, { pid: 7, host: "other-machine", heartbeatMs: 10_000 }, 3 * MINUTES);
    take(silent);
    expect(owner(silent)).toMatchObject({ pid: process.pid, host: os.hostname() });
  });

  test("a live process on this machine whose heartbeat stopped (hung) loses its lock; with a fresh heartbeat it keeps it", () => {
    const alive = process.ppid; // the test runner's parent: certainly running
    const fresh = tmp();
    foreignLock(fresh, { pid: alive, host: os.hostname(), heartbeatMs: 10_000 }, 5_000);
    expect(() => lockFolder(fresh)).toThrow(/already in use by process/);
    const hung = tmp();
    foreignLock(hung, { pid: alive, host: os.hostname(), heartbeatMs: 10_000 }, 3 * MINUTES);
    take(hung);
    expect(owner(hung).pid).toBe(process.pid);
  });

  test("a lock from before heartbeats (no heartbeatMs) keeps the old rules: never taken over from another machine", () => {
    const dir = tmp();
    foreignLock(dir, { pid: 7, host: "old-version-machine" }, 60 * MINUTES);
    expect(() => lockFolder(dir)).toThrow(/old-version-machine.*If that process is gone, delete/);
  });

  test("our own pid on this machine, in a lock we do not hold, is an earlier life of this pid: taken over at once", () => {
    const dir = tmp();
    foreignLock(dir, { pid: process.pid, host: os.hostname(), heartbeatMs: 10_000 }, 1_000);
    take(dir);
    expect(owner(dir).startedAt).not.toBe("earlier");
  });

  test("another machine's process with our pid is not mistaken for our own earlier life", () => {
    const dir = tmp();
    foreignLock(dir, { pid: process.pid, host: "twin-machine", heartbeatMs: 10_000 }, 1_000);
    expect(() => lockFolder(dir)).toThrow(/twin-machine/);
  });
});

describe("a real holder", () => {
  const durablePath = path.resolve(import.meta.dir, "../src/utils/durable.ts");

  test("keeps the folder while it runs, and loses it once it is frozen and its heartbeat stops", async () => {
    setLockTiming({ staleMs: 400 });
    const dir = tmp();
    const code = `import { lockFolder, setLockTiming } from ${JSON.stringify(durablePath)}; setLockTiming({ heartbeatMs: 50 }); lockFolder(${JSON.stringify(dir)}); console.log("locked"); setInterval(() => {}, 1000);`;
    const child = Bun.spawn(["bun", "-e", code], { stdout: "pipe", stderr: "pipe" });
    children.push(child);
    const reader = child.stdout.getReader();
    let seen = "";
    while (!seen.includes("locked")) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`child exited before locking: ${await new Response(child.stderr).text()}`);
      seen += new TextDecoder().decode(value);
    }
    await Bun.sleep(700); // longer than the stale age: only the child's heartbeat keeps the lock
    expect(() => lockFolder(dir)).toThrow(/already in use by process/);
    child.kill("SIGSTOP"); // alive but silent, like a hung process
    await Bun.sleep(700);
    take(dir);
    expect(owner(dir).pid).toBe(process.pid);
  });
});
