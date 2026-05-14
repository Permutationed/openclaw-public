/**
 * Generic in-process async mutex. The returned function serializes calls:
 * each invocation waits for the previous one to settle before running.
 * Use one mutex per critical section.
 */
export type AsyncMutex = <T>(fn: () => Promise<T>) => Promise<T>;

export function createAsyncMutex(): AsyncMutex {
  let tail: Promise<void> = Promise.resolve();
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = tail;
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    tail = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

/** Per-path async in-process mutex. Use `withOsFileLock` for cross-process safety. */
const LOCKS = new Map<string, Promise<void>>();

export async function withFileLock<T>(
  path: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = LOCKS.get(path) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  // Store the chained promise in a single variable so the post-finally
  // identity check matches what we put in the map. Previously
  // `prev.then(() => next)` was called twice and produced two different
  // Promise objects, so the cleanup branch's strict-equal check never
  // matched and the map grew unbounded for long-lived processes.
  const chained = prev.then(() => next);
  LOCKS.set(path, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    // Only delete if no later acquirer has overwritten this entry. This
    // prevents the entry from accumulating for paths that are touched
    // many times across the process lifetime (audit logs, queue files).
    if (LOCKS.get(path) === chained) {
      LOCKS.delete(path);
    }
  }
}

import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { openSync, closeSync, unlinkSync, fsyncSync, readFileSync } from "node:fs";

/**
 * Atomic file write: write to temp + rename. Avoids partially-written files
 * being visible to readers. Caller still wraps in withFileLock for ordering.
 *
 * fsync the temp file before rename so a power loss between the write() and
 * rename() doesn't leave a zero-byte file at the target path on crash.
 *
 * BUG_AUDIT #084: POSIX durability for rename() requires fsyncing the
 * containing directory AFTER the rename so the directory entry update is
 * flushed. Without this, a crash between rename() and dir-fsync can leave the
 * old name visible again on recovery. `_fsyncDir` is injectable for testing.
 */
export async function atomicWrite(
  path: string,
  content: string,
  opts: { _fsyncDir?: (dir: string) => Promise<void> } = {},
): Promise<void> {
  const dir = dirname(path);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  // Open + write + fsync + close + rename. The dedicated handle path lets us
  // call fsync; fs.writeFile cannot fsync.
  const fh = await fs.open(tmp, "w");
  try {
    await fh.writeFile(content, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmp, path);
  // fsync the parent directory so the rename's directory entry is durable.
  const realFsyncDir = async (d: string) => {
    const dh = await fs.open(d, "r");
    try { await dh.sync(); } finally { await dh.close(); }
  };
  const fsyncDir = opts._fsyncDir ?? realFsyncDir;
  await fsyncDir(dir);
}

export async function atomicWriteJson(path: string, obj: unknown): Promise<void> {
  await atomicWrite(path, JSON.stringify(obj, null, 2));
}

/** Append one JSON-encoded record + "\n" to `path`, serialized via withFileLock. */
export async function appendJsonlLine(path: string, obj: unknown): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });
  await withFileLock(path, async () => {
    await fs.appendFile(path, JSON.stringify(obj) + "\n", "utf8");
  });
}

/** Cross-process advisory lock backed by an O_EXCL lockfile (`<path>.lock`); reclaims after dead-pid probe. */
export async function withOsFileLock<T>(
  path: string,
  fn: () => Promise<T>,
  opts: { timeoutMs?: number } = {},
): Promise<T> {
  const lockPath = `${path}.lock`;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const start = Date.now();
  let fd: number | null = null;
  let staleReclaimAttempted = false;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      // O_EXCL + O_CREAT + O_WRONLY: fail if file exists. mkdir parent first.
      await fs.mkdir(dirname(lockPath), { recursive: true });
      fd = openSync(lockPath, "wx");
      try {
        // Write owner pid for forensics AND stale-lock detection on the
        // EEXIST branch above. Non-fatal if the write fails — a holder
        // without a pid record will be reclaimed via mtime fallback below.
        const buf = Buffer.from(`${process.pid}\n`, "utf8");
        // Use sync write on the fd; we already hold it.
        const { writeSync } = await import("node:fs");
        writeSync(fd, buf);
        fsyncSync(fd);
      } catch {
        /* non-fatal */
      }
      break;
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "EEXIST") throw err;

      // EEXIST: try to detect a stale lockfile (holder crashed). Only attempt
      // reclamation ONCE per acquire to avoid a thrash-loop where two callers
      // both think the lock is stale.
      if (!staleReclaimAttempted) {
        staleReclaimAttempted = true;
        const reclaimed = await tryReclaimStaleLock(lockPath);
        if (reclaimed) {
          // Skip the backoff so the immediately-following loop iteration
          // wins the lock against any other waiters that haven't reclaimed.
          continue;
        }
      }

      if (Date.now() - start > timeoutMs) {
        throw new Error(`withOsFileLock: timed out waiting for ${lockPath}`);
      }
      await new Promise((r) => setTimeout(r, 25 + Math.random() * 25));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      if (fd !== null) closeSync(fd);
    } catch {
      /* ignore */
    }
    try {
      unlinkSync(lockPath);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Probe whether a lockfile is stale by checking if the pid recorded inside it
 * is still alive. Uses JSON format `{ pid: number, ctime?: number }`.
 *
 * BUG_AUDIT #033: mtime fallback and unparseable-pid branches previously
 * unlinked without confirming the file was unchanged, allowing a second
 * contender to acquire between read/stat and unlink and then lose ITS lock.
 * Fix: only unlink when we have a parseable pid AND ESRCH confirms it is gone.
 * Mtime fallback and unparseable branches now return false (treat as not stale).
 */
export function reclaimIfStale(path: string): boolean {
  let meta: { pid: number; ctime?: number };
  try {
    meta = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
  if (typeof meta.pid !== "number" || !Number.isFinite(meta.pid)) return false;
  try {
    process.kill(meta.pid, 0); // alive — signal 0 is a liveness probe
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") {
      try { unlinkSync(path); return true; } catch { return false; }
    }
    return false;
  }
}

/** Unlink a lockfile if its holder pid is dead; never reclaim same-pid (would race in-process holders). */
async function tryReclaimStaleLock(lockPath: string): Promise<boolean> {
  let pidStr = "";
  try {
    pidStr = readFileSync(lockPath, "utf8").trim();
  } catch {
    /* fall through to mtime check */
  }
  const pid = Number.parseInt(pidStr, 10);
  if (Number.isFinite(pid) && pid > 0) {
    if (pid === process.pid) {
      // Same-process: another in-process caller holds it — let
      // withFileLock serialize them. Don't reclaim.
      return false;
    }
    let alive = true;
    try {
      // signal 0 is the kernel liveness probe. Throws ESRCH if the process
      // is gone, EPERM if it exists but we can't signal it (still alive).
      process.kill(pid, 0);
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ESRCH") alive = false;
      // EPERM => still alive; treat as held.
    }
    if (!alive) {
      // BUG_AUDIT #042 (P1): re-read the lockfile and confirm it still
      // holds the same dead pid before unlinking. Without this, a process
      // C that read pid `A` (dead) could unlink a lockfile that process B
      // just acquired (live). The re-check window is tiny and inode-stable
      // because we read the file content rather than racing on the path.
      try {
        const recheck = readFileSync(lockPath, "utf8").trim();
        if (recheck !== pidStr) {
          // Someone else won the lock since we read it; back off.
          return false;
        }
      } catch (e) {
        const ee = e as NodeJS.ErrnoException;
        // Already gone — another waiter reclaimed; equivalent win for us.
        if (ee.code === "ENOENT") return true;
        return false;
      }
      try {
        unlinkSync(lockPath);
        return true;
      } catch (e) {
        const ee = e as NodeJS.ErrnoException;
        if (ee.code === "ENOENT") return true;
      }
    }
    return false;
  }
  // No usable pid record. BUG_AUDIT #033: do NOT unlink without a parseable
  // pid — mtime fallback races with a second contender. Treat as not stale.
  return false;
}
