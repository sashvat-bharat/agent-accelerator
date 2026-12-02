/**
 * How the SDK writes state to disk safely. One writer for sessions, scheduled
 * actions and the catalog cache: a crash or a power cut leaves either the old
 * file or the new one, never a torn mix, and the last good version is kept as
 * `<file>.bak`. Also the one-process-per-folder lock and the stale temp-file sweep.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ConfigError } from "../types/errors.ts";

/** Flushes a folder's entries (a new or renamed file) to disk; best effort because some platforms cannot open a folder. */
export function fsyncFolder(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch {
    // why: Windows (and some filesystems) refuse to open or fsync a folder; the file itself is already flushed.
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // why: closing a read-only folder handle cannot lose data.
      }
    }
  }
}

/**
 * Durable atomic write: temp file (0600) -> fsync -> previous version kept as `<file>.bak` (hard link, no copy)
 * -> rename -> fsync of the folder. Throws on failure; the temp file is removed. `backup: false` skips the `.bak`.
 */
export function writeFileDurable(
  filePath: string,
  content: string | Uint8Array,
  opts: { backup?: boolean } = {}
): void {
  const dir = path.dirname(filePath);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // why: a missing folder surfaces as the open() error below, with a clearer path.
  }
  const rand = globalThis.crypto?.randomUUID?.().slice(0, 8) ?? Math.random().toString(36).slice(2, 8);
  const tmp = `${filePath}.tmp-${process.pid}-${rand}`;
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (opts.backup !== false) {
      try {
        fs.rmSync(`${filePath}.bak`, { force: true });
        fs.linkSync(filePath, `${filePath}.bak`); // the old inode survives the rename below
      } catch {
        // why: no previous version (first write) or no hard links on this filesystem: the write still goes ahead.
      }
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // why: the original error is the one worth reporting.
    }
    throw err;
  }
  fsyncFolder(dir);
}

/**
 * Reads `file`; when `isValid` rejects it, falls back to `<file>.bak`. `undefined` when the file is missing (a deleted
 * file is never resurrected from its backup). When both are invalid the primary text comes back, `fromBackup: false`.
 */
export function readWithBackup(
  file: string,
  isValid: (text: string) => boolean
): { text: string; fromBackup: boolean } | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  if (isValid(text)) return { text, fromBackup: false };
  try {
    const backup = fs.readFileSync(`${file}.bak`, "utf8");
    if (isValid(backup)) return { text: backup, fromBackup: true };
  } catch {
    // why: no backup to fall back to.
  }
  return { text, fromBackup: false };
}

// ---------------------------------------------------------------------------
// One process per folder (used for session folders)
// ---------------------------------------------------------------------------

/** Folders this process holds, with how many holders each (the lock is re-entrant: many Agents share one home). */
const heldFolders = new Map<string, number>();
let exitHookInstalled = false;

/** How often a holder refreshes the heartbeat of its folder locks: the lock file's modification time. */
const LOCK_HEARTBEAT_MS = 10_000;
/** A lock with a heartbeat older than this is stale on any machine: its process stopped or hung, or the folder was moved. */
const LOCK_STALE_MS = 120_000;
let lockTiming = { heartbeatMs: LOCK_HEARTBEAT_MS, staleMs: LOCK_STALE_MS };
let heartbeat: ReturnType<typeof setInterval> | undefined;

/** Refreshes the heartbeat (modification time) of every folder lock this process holds. Touching only sets the time, so it never replaces a lock another process took over; in: the heartbeat timer, out: the lock files' times. */
export function beatHeldLocks(): void {
  const now = new Date();
  for (const dir of heldFolders.keys()) {
    try {
      fs.utimesSync(path.join(dir, ".lock"), now, now);
    } catch {
      // why: a lock removed meanwhile (the folder was deleted) has no heartbeat to keep.
    }
  }
}

// Runs the one heartbeat timer while this process holds a folder and stops it when it holds none; unref'd, so it never keeps the process alive; in: lockFolder and unlockFolder, out: the timer.
function syncHeartbeat(): void {
  if (heldFolders.size > 0 && heartbeat === undefined) {
    heartbeat = setInterval(beatHeldLocks, lockTiming.heartbeatMs);
    heartbeat.unref?.();
  } else if (heldFolders.size === 0 && heartbeat !== undefined) {
    clearInterval(heartbeat);
    heartbeat = undefined;
  }
}

/** Test only: sets the heartbeat period and the stale age of folder locks (no argument restores 10 s and 120 s) and restarts the timer. */
export function setLockTiming(timing?: { heartbeatMs?: number; staleMs?: number }): void {
  lockTiming = {
    heartbeatMs: timing?.heartbeatMs ?? LOCK_HEARTBEAT_MS,
    staleMs: timing?.staleMs ?? LOCK_STALE_MS,
  };
  if (heartbeat !== undefined) clearInterval(heartbeat);
  heartbeat = undefined;
  syncHeartbeat();
}

// How long ago a lock file's heartbeat was, in ms (0 for a time in the future, from another machine's clock); undefined when it is gone; in: lockFolder, out: the age.
function heartbeatAge(lockFile: string): number | undefined {
  try {
    return Math.max(0, Date.now() - fs.statSync(lockFile).mtimeMs);
  } catch {
    return undefined;
  }
}

// Blocks the thread for `ms` (a lock file being written by another process is the only reason to wait); in: a short delay, out: nothing.
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** True while process `pid` exists (EPERM means it exists but belongs to someone else); in: a pid from a lock or heartbeat file, out: the stale checks. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

// Removes the locks this process still holds when it exits normally; a killed process leaves its lock for the next start to detect as stale.
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const dir of heldFolders.keys()) {
      try {
        fs.rmSync(path.join(dir, ".lock"), { force: true });
      } catch {
        // why: nothing can be reported while exiting; a leftover lock is detected as stale.
      }
    }
  });
}

// Deletes leftover `<file>.tmp-<pid>-<rand>` files of writes that never finished; only safe while holding the folder lock; in: a locked folder, out: nothing.
function sweepTempFiles(dir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sweepTempFiles(full);
    else if (/\.tmp-\d+-[0-9a-z]+$/.test(entry.name)) {
      try {
        fs.rmSync(full, { force: true });
      } catch {
        // why: an undeletable leftover is harmless.
      }
    }
  }
}

/**
 * Takes the one-process lock of a folder (`<dir>/.lock` = pid, host, start time, heartbeat period) and sweeps the temp
 * files of writes that never finished. Re-entrant inside one process. While held, the lock file's modification time is
 * refreshed every 10 s (the heartbeat). Throws `ConfigError` at once when another live process holds it. Taken over: a
 * lock whose heartbeat is over 120 s old (from any machine: a stopped or hung process, a moved folder), one left by a
 * dead process on this machine, and an unreadable one. A lock without a heartbeat (an older SDK version) keeps the old
 * rules: never taken over from another machine. Local disks only.
 */
export function lockFolder(folder: string): void {
  const dir = path.resolve(folder);
  const holds = heldFolders.get(dir);
  if (holds !== undefined) {
    heldFolders.set(dir, holds + 1);
    return;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = path.join(dir, ".lock");
  const mine = JSON.stringify({
    pid: process.pid,
    host: os.hostname(),
    startedAt: new Date().toISOString(),
    heartbeatMs: LOCK_HEARTBEAT_MS, // says the holder keeps the heartbeat, so a silent lock can be taken over
  });
  let unreadable = 0;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      try {
        fs.writeFileSync(fd, mine);
      } finally {
        fs.closeSync(fd);
      }
      heldFolders.set(dir, 1);
      installExitHook();
      syncHeartbeat();
      sweepTempFiles(dir);
      return;
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") throw err;
    }
    let text = "";
    try {
      text = fs.readFileSync(lockFile, "utf8");
    } catch {
      continue; // released between the open and the read: try again
    }
    let owner: { pid?: unknown; host?: unknown; startedAt?: unknown; heartbeatMs?: unknown } | undefined;
    try {
      owner = JSON.parse(text);
    } catch {
      owner = undefined;
    }
    const age = heartbeatAge(lockFile);
    if (age === undefined) continue; // released meanwhile: try again
    if (typeof owner?.pid !== "number") {
      // Empty or garbage: another process may be mid-write. Give it a moment, then treat it as stale.
      if (++unreadable <= 5) {
        pause(40);
        continue;
      }
    } else if (!(typeof owner.heartbeatMs === "number" && age > lockTiming.staleMs)) {
      // A live heartbeat (or a lock from before heartbeats): the owner decides.
      const sameHost = owner.host === os.hostname();
      const wait =
        typeof owner.heartbeatMs === "number"
          ? ` It is taken over by itself once its heartbeat stops for ${Math.round(lockTiming.staleMs / 1000)} s (about ${Math.max(1, Math.ceil((lockTiming.staleMs - age) / 1000))} s from now), or delete "${lockFile}".`
          : ` If that process is gone, delete "${lockFile}".`;
      if (!sameHost) {
        throw new ConfigError(
          `[Agent Accelerator] Folder "${dir}" is locked by host "${String(owner.host)}" (process ${owner.pid}). Only local disks are supported: use a folder on this machine.${wait}`
        );
      }
      if (owner.pid !== process.pid && processAlive(owner.pid)) {
        throw new ConfigError(
          `[Agent Accelerator] Folder "${dir}" is already in use by process ${owner.pid} (started ${String(owner.startedAt)}). ` +
            `Only one process may use it at a time: stop that process or use another folder (Agent \`home\` or setHome()).${wait}`
        );
      }
    }
    // Stale (a heartbeat that stopped, a dead owner on this machine, our own pid from an earlier life, or unreadable):
    // take it over, but only if nobody replaced it or beat it meanwhile.
    try {
      const still = fs.readFileSync(lockFile, "utf8") === text && (heartbeatAge(lockFile) ?? 0) >= age;
      if (still) fs.rmSync(lockFile, { force: true });
    } catch {
      // why: it vanished: the next loop turn creates it.
    }
  }
}

/**
 * Lets go of one hold that `lockFolder` gave. The last holder in this process removes the lock file (when it is still
 * this process's), so another process may open the folder, and with `removeIfEmpty` also the folder when nothing is
 * left in it. A folder this process does not hold is left alone.
 */
export function unlockFolder(folder: string, opts?: { removeIfEmpty?: boolean }): void {
  const dir = path.resolve(folder);
  const holds = heldFolders.get(dir);
  if (holds === undefined) return;
  if (holds > 1) {
    heldFolders.set(dir, holds - 1);
    return;
  }
  heldFolders.delete(dir);
  syncHeartbeat();
  const lockFile = path.join(dir, ".lock");
  try {
    if ((JSON.parse(fs.readFileSync(lockFile, "utf8")) as { pid?: unknown }).pid === process.pid)
      fs.rmSync(lockFile, { force: true });
  } catch {
    // why: a lock that is gone or unreadable is not this process's to remove.
  }
  if (!opts?.removeIfEmpty) return;
  try {
    fs.rmdirSync(dir); // fails on a folder that holds anything
  } catch {
    // why: the folder holds files (a saved session), or is gone: it stays as it is.
  }
}

/** Longest a short mutex may be held before it counts as stale even though its owner process is alive (a hung holder). */
const MUTEX_MAX_AGE_MS = 30_000;
/** Longest a caller waits for a short mutex before getting a ConfigError. */
const MUTEX_WAIT_MS = 10_000;
/** Mutex files this process holds right now; a second `withFileMutex` on the same file inside `fn` would deadlock, so it throws. */
const heldMutexes = new Set<string>();

/**
 * Runs `fn` while holding a short mutex file (`lockFile`, created with O_EXCL, content = pid, host, time), so several
 * processes can change one shared file without losing updates. Hold it for milliseconds only: `fn` must be synchronous and
 * quick. A waiter retries every few ms; a holder whose pid is gone (same host) or whose lock is older than 30 s is taken
 * over; a holder taken over that way leaves the file alone when it ends (it is the new holder's now). Not re-entrant (a
 * nested call on the same file throws). The folder of `lockFile` must exist: if it is removed meanwhile
 * (its owner deleted it) the call throws the plain `ENOENT` error, and the caller decides what that means. Throws
 * `ConfigError` after 10 s of waiting. Local disks only.
 */
export function withFileMutex<T>(lockFile: string, fn: () => T): T {
  const file = path.resolve(lockFile);
  if (heldMutexes.has(file))
    throw new ConfigError(`[Agent Accelerator] Mutex "${file}" is already held by this process (nested use).`);
  const mine = JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() });
  const deadline = Date.now() + MUTEX_WAIT_MS;
  let unreadable = 0;
  for (;;) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      try {
        fs.writeFileSync(fd, mine);
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") throw err;
    }
    let text = "";
    let mtime = 0;
    try {
      text = fs.readFileSync(file, "utf8");
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      continue; // released between the open and the read: try again
    }
    let owner: { pid?: unknown; host?: unknown } | undefined;
    try {
      owner = JSON.parse(text);
    } catch {
      owner = undefined;
    }
    let stale = false;
    if (typeof owner?.pid !== "number")
      stale = ++unreadable > 5; // empty or garbage: another process may be mid-write
    else if (owner.host === os.hostname() && !processAlive(owner.pid)) stale = true;
    else if (Date.now() - mtime > MUTEX_MAX_AGE_MS) stale = true;
    if (stale) {
      try {
        if (fs.readFileSync(file, "utf8") === text) fs.rmSync(file, { force: true });
      } catch {
        // why: it vanished: the next loop turn creates it.
      }
      continue;
    }
    if (Date.now() > deadline)
      throw new ConfigError(
        `[Agent Accelerator] Timed out after ${MUTEX_WAIT_MS} ms waiting for the lock "${file}" (held by process ${String(owner?.pid)}).`
      );
    pause(typeof owner?.pid === "number" ? 2 : 40);
  }
  heldMutexes.add(file);
  try {
    return fn();
  } finally {
    heldMutexes.delete(file);
    try {
      if (fs.readFileSync(file, "utf8") === mine) fs.rmSync(file, { force: true }); // after a pause past 30 s another holder may own it now
    } catch {
      // why: gone already (taken over and released) or unreadable: not this holder's to remove; a leftover is stale for the next caller.
    }
  }
}
