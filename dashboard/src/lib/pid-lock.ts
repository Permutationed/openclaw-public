import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * Cross-process PID lock helper.
 *
 * Consolidates the near-identical O_EXCL+stale-PID-detect pattern that the
 * LinkedIn drip sender, the LinkedIn profile-dir lock, and the X profile-dir
 * lock had each re-implemented. Each call site keeps its own diagnostic
 * `Error` subclass via the `errorClass`/`errorMessage` factory; defaults
 * produce a generic `Error` with a sensible message so callers can opt out.
 *
 * Semantics (matches the prior three implementations):
 *   1. mkdir -p parent
 *   2. atomic O_EXCL create
 *   3. on EEXIST: parse pid; `process.kill(pid, 0)`:
 *        - alive (no throw or EPERM) by another pid → throw configured error
 *        - ESRCH / unparseable → stale; unlink + retry once
 *        - same pid as us → idempotent re-acquire success
 *   4. write own pid + epoch on acquire so release-only-if-owned can verify.
 */

export interface AcquirePidLockOpts {
  errorClass?: new (info: { pid: number; file: string; raw?: string }) => Error;
  errorMessage?: (info: { pid: number; file: string; raw?: string }) => string;
}

function defaultMessage(info: { pid: number; file: string }): string {
  return `pid lock held by another live process (pid=${info.pid}, file=${info.file})`;
}

function buildHeldError(
  pid: number,
  file: string,
  raw: string | undefined,
  opts: AcquirePidLockOpts | undefined,
): Error {
  const Cls = opts?.errorClass;
  if (Cls) {
    return new Cls({ pid, file, raw });
  }
  const msg = opts?.errorMessage
    ? opts.errorMessage({ pid, file, raw })
    : defaultMessage({ pid, file });
  return new Error(msg);
}

function writePidPayload(file: string): void {
  // O_EXCL atomic claim. Caller has already handled EEXIST upstream.
  const fd = openSync(file, "wx");
  try {
    writeSync(fd, `${process.pid} ${Date.now()}\n`);
  } finally {
    closeSync(fd);
  }
}

/**
 * BUG_AUDIT #044 (P1): per-file reentrant depth counter. Without this,
 * an outer caller acquires (depth 1), inner helper re-acquires (depth 1
 * still — old behavior), inner releases and unlinks the file, outer's
 * critical section is now unprotected. With depth tracking, inner
 * acquire bumps depth to 2, inner release drops to 1 (no unlink), outer
 * release drops to 0 (unlink).
 */
const reentrantDepth = new Map<string, number>();

/** Test hook: clear depth state. Production code should not call this. */
export function __resetPidLockDepthForTests(): void {
  reentrantDepth.clear();
}

function parsePidFromFile(file: string): { pid: number | null; raw: string } {
  let raw = "";
  try {
    raw = readFileSync(file, "utf8").trim();
  } catch {
    return { pid: null, raw };
  }
  // Files may carry just `<pid>` (legacy) or `<pid> <epoch>` (current).
  const first = raw.split(/\s+/)[0] ?? "";
  const n = Number(first);
  if (!Number.isFinite(n) || n <= 0) return { pid: null, raw };
  return { pid: n, raw };
}

/**
 * Atomically claim the pid lock at `file`. Throws a configured error if it
 * is held by a live, foreign process. Returns silently when the same
 * process re-acquires (idempotent).
 */
export function acquirePidLockSync(file: string, opts?: AcquirePidLockOpts): void {
  mkdirSync(dirname(file), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writePidPayload(file);
      // Fresh acquire — depth starts at 1.
      reentrantDepth.set(file, 1);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
    }

    const { pid, raw } = parsePidFromFile(file);
    if (pid === null) {
      // Unparseable / vanished — treat as stale and clobber.
      try { unlinkSync(file); } catch { /* race: already gone */ }
      continue;
    }
    if (pid === process.pid) {
      // BUG_AUDIT #044 (P1): re-entrant within same process. Bump the depth
      // so the matching release() doesn't unlink while the outer caller is
      // still holding.
      reentrantDepth.set(file, (reentrantDepth.get(file) ?? 1) + 1);
      return;
    }
    let liveness: "alive" | "stale" = "stale";
    try {
      process.kill(pid, 0);
      // No throw: the holder is alive and we have permission to signal it.
      liveness = "alive";
    } catch (killErr) {
      const killCode = (killErr as NodeJS.ErrnoException).code;
      // EPERM: process exists but we can't signal it — still held.
      // ESRCH or other: process is gone — stale.
      liveness = killCode === "EPERM" ? "alive" : "stale";
    }
    if (liveness === "alive") {
      throw buildHeldError(pid, file, raw, opts);
    }
    // Stale → unlink and retry the O_EXCL claim.
    // BUG_AUDIT #043 (P1): re-read the lockfile content before unlinking,
    // so a concurrent claimer that won between our parse and our unlink
    // doesn't lose its lock. If the content changed, back off and retry.
    try {
      const { raw: recheck } = parsePidFromFile(file);
      if (recheck === raw) {
        unlinkSync(file);
      } else {
        // Someone else acquired since we sampled — let the next loop
        // iteration re-evaluate liveness on the new holder.
        continue;
      }
    } catch { /* swallow — race tolerated */ }
  }

  // Last attempt lost the race to another claimer. Treat as held.
  const { pid, raw } = parsePidFromFile(file);
  throw buildHeldError(pid ?? -1, file, raw, opts);
}

/**
 * Remove the lock file only if its recorded pid matches `process.pid`.
 * Best-effort: any IO error is swallowed (the lock is advisory).
 */
export function releasePidLockSync(file: string): void {
  try {
    if (!existsSync(file)) {
      reentrantDepth.delete(file);
      return;
    }
    const { pid } = parsePidFromFile(file);
    if (pid === null || pid !== process.pid) return;
    // BUG_AUDIT #044 (P1): decrement the depth and only unlink when it
    // reaches zero. Without this, an inner reentrant release would unlink
    // the file while the outer scope still expected to be holding it.
    const depth = reentrantDepth.get(file) ?? 1;
    if (depth > 1) {
      reentrantDepth.set(file, depth - 1);
      return;
    }
    reentrantDepth.delete(file);
    unlinkSync(file);
  } catch {
    /* best-effort */
  }
}

/**
 * Read-only probe. Reports whether a parseable pid is currently recorded
 * in the lock file. Does NOT verify liveness — callers wanting that should
 * use `acquirePidLockSync` and observe the throw / no-throw outcome.
 */
export function isPidLockHeld(file: string): { held: boolean; pid?: number } {
  if (!existsSync(file)) return { held: false };
  const { pid } = parsePidFromFile(file);
  if (pid === null) return { held: false };
  return { held: true, pid };
}
