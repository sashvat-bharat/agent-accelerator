/**
 * How the SDK writes state to disk safely. One writer for sessions, scheduled
 * actions and the catalog cache: a crash or a power cut leaves either the old
 * file or the new one, never a torn mix, and the last good version is kept as
 * `<file>.bak`. Also the one-process-per-folder lock and the stale temp-file sweep.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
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
  isValid: (text: string) => boolean,
  opts?: { throwOnReadError?: boolean }
): { text: string; fromBackup: boolean } | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (opts?.throwOnReadError && (err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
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

/** Folders this process holds, with hold count and unique ownership token (the lock is re-entrant: many Agents share one home). */
const heldFolders = new Map<string, { holds: number; token: string }>();
let exitHookInstalled = false;

/** How often a holder refreshes the heartbeat of its folder locks: the lock file's modification time. */
const LOCK_HEARTBEAT_MS = 10_000;
/** A lock with a heartbeat older than this is stale on any machine: its process stopped or hung, or the folder was moved. */
const LOCK_STALE_MS = 120_000;
let lockTiming = { heartbeatMs: LOCK_HEARTBEAT_MS, staleMs: LOCK_STALE_MS };
let heartbeat: ReturnType<typeof setInterval> | undefined;

// True when `lockFile` still holds the exact ownership token of this holder; in: heartbeat, unlock, exit hook, ownsFolderLock, out: boolean.
function hasLockToken(lockFile: string, token: string): boolean {
  try {
    return (JSON.parse(fs.readFileSync(lockFile, "utf8")) as { token?: unknown }).token === token;
  } catch {
    return false;
  }
}

/** True when this process still owns the lock file of `folder` (returns false if another process took it over). */
export function ownsFolderLock(folder: string): boolean {
  const dir = path.resolve(folder);
  const entry = heldFolders.get(dir);
  if (!entry) return false;
  return hasLockToken(path.join(dir, ".lock"), entry.token);
}

// Atomically removes a stale lock file only while holding an exclusive `.takeover` guard, so two processes can never both delete a fresh lock; in: lockFolder and withFileMutex, out: true when removed.
function removeStaleLockAtomically(lockFile: string, expectedText: string, expectedAge?: number): boolean {
  const guard = `${lockFile}.takeover`;
  let fd: number;
  try {
    fd = fs.openSync(guard, "wx", 0o600);
    fs.closeSync(fd);
  } catch (err) {
    if ((err as { code?: string }).code === "EEXIST") {
      try {
        if (Date.now() - fs.statSync(guard).mtimeMs > 10_000) fs.rmSync(guard, { force: true });
      } catch {
        // why: guard vanished meanwhile; caller retries.
      }
    }
    return false;
  }
  try {
    const current = fs.readFileSync(lockFile, "utf8");
    const ageOk = expectedAge === undefined || (heartbeatAge(lockFile) ?? 0) >= expectedAge;
    if (current === expectedText && ageOk) {
      fs.rmSync(lockFile, { force: true });
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(guard, { force: true });
    } catch {
      // why: best-effort cleanup; stale guards expire after 10 s.
    }
  }
}

/** Refreshes the heartbeat (modification time) of every folder lock this process still owns; drops any lock taken over by another process. */
export function beatHeldLocks(): void {
  const now = new Date();
  for (const [dir, entry] of heldFolders.entries()) {
    const lockFile = path.join(dir, ".lock");
    if (!hasLockToken(lockFile, entry.token)) {
      heldFolders.delete(dir);
      continue;
    }
    try {
      fs.utimesSync(lockFile, now, now);
    } catch {
      // why: a lock removed meanwhile (the folder was deleted) has no heartbeat to keep.
    }
  }
  syncHeartbeat();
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

// Removes the locks this process still owns (matching token) when it exits normally; a killed process leaves its lock for the next start to detect as stale.
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const [dir, entry] of heldFolders.entries()) {
      const lockFile = path.join(dir, ".lock");
      try {
        if (hasLockToken(lockFile, entry.token)) fs.rmSync(lockFile, { force: true });
      } catch {
        // why: nothing can be reported while exiting; a leftover lock is detected as stale.
      }
    }
  });
}

// Deletes leftover `<file>.tmp-<pid>-<rand>` files of writes that never finished; when `onlyFile` is given, sweeps only temp files of that single file in `dir` (no recursion); in: a locked folder, out: nothing.
function sweepTempFiles(dir: string, onlyFile?: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const base = onlyFile ? path.basename(onlyFile) : undefined;
  const match = (name: string): boolean =>
    base !== undefined
      ? name.startsWith(`${base}.tmp-`) && /^\d+-[0-9a-z]+$/.test(name.slice(base.length + 5))
      : /\.tmp-\d+-[0-9a-z]+$/.test(name);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (base === undefined) sweepTempFiles(full);
    } else if (match(entry.name)) {
      try {
        fs.rmSync(full, { force: true });
      } catch {
        // why: an undeletable leftover is harmless.
      }
    }
  }
}

/**
 * Takes the one-process lock of a folder (`<dir>/.lock` = pid, host, start time) and sweeps the temp files of writes
 * that never finished. Re-entrant inside one process. While held, the lock file's modification time is refreshed every
 * 10 s (the heartbeat). Throws `ConfigError` at once when another live process holds it. Taken over: a lock whose
 * heartbeat is over 120 s old (from any machine: a stopped or hung process, a moved folder), one left by a dead process
 * on this machine, and an unreadable one. Local disks only.
 */
export function lockFolder(folder: string, opts?: { sweepFile?: string }): void {
  const dir = path.resolve(folder);
  const existing = heldFolders.get(dir);
  if (existing !== undefined) {
    existing.holds += 1;
    return;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = path.join(dir, ".lock");
  const token = randomUUID();
  const mine = JSON.stringify({
    pid: process.pid,
    host: os.hostname(),
    token,
    startedAt: new Date().toISOString(),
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
      heldFolders.set(dir, { holds: 1, token });
      installExitHook();
      syncHeartbeat();
      sweepTempFiles(dir, opts?.sweepFile);
      return;
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") throw err;
    }
    let text = "";
    try {
      text = fs.readFileSync(lockFile, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue; // released between the open and the read: try again
      throw new ConfigError(
        `[Agent Accelerator] Cannot read lock file "${lockFile}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
    let owner: { pid?: unknown; host?: unknown; startedAt?: unknown } | undefined;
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
    } else if (age <= lockTiming.staleMs) {
      // A live heartbeat: the owner decides.
      const sameHost = owner.host === os.hostname();
      const wait = ` It is taken over by itself once its heartbeat stops for ${Math.round(lockTiming.staleMs / 1000)} s (about ${Math.max(1, Math.ceil((lockTiming.staleMs - age) / 1000))} s from now), or delete "${lockFile}".`;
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
    // take it over atomically under a `.takeover` guard so two processes never delete a fresh lock.
    removeStaleLockAtomically(lockFile, text, age);
  }
}

/**
 * Lets go of one hold that `lockFolder` gave. The last holder in this process removes the lock file (when it still
 * carries this process's token), so another process may open the folder, and with `removeIfEmpty` also the folder when
 * nothing is left in it. A folder this process does not hold is left alone.
 */
export function unlockFolder(folder: string, opts?: { removeIfEmpty?: boolean }): void {
  const dir = path.resolve(folder);
  const entry = heldFolders.get(dir);
  if (entry === undefined) return;
  if (entry.holds > 1) {
    entry.holds -= 1;
    return;
  }
  heldFolders.delete(dir);
  syncHeartbeat();
  const lockFile = path.join(dir, ".lock");
  try {
    if (hasLockToken(lockFile, entry.token)) fs.rmSync(lockFile, { force: true });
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
  const mine = JSON.stringify({ pid: process.pid, host: os.hostname(), token: randomUUID(), at: Date.now() });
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
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue; // released between the open and the read: try again
      throw new ConfigError(
        `[Agent Accelerator] Cannot read lock file "${file}": ${err instanceof Error ? err.message : String(err)}`
      );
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
      removeStaleLockAtomically(file, text);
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
