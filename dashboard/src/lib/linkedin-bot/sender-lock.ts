import { promises as fs } from "node:fs";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { campaignDir } from "@/lib/campaigns/targets";
import { acquirePidLockSync, releasePidLockSync } from "@/lib/pid-lock";

/**
 * Cross-process per-slug PID lock for the LinkedIn drip sender.
 * Both the dashboard runner and the standalone CLI script honor the same
 * `<campaign>/sender.pid` file so the dashboard cannot start a drip while
 * the CLI is running, and vice versa.
 */
export function senderLockFile(slug: string): string {
  return join(/* turbopackIgnore: true */ campaignDir(slug), "sender.pid");
}

/**
 * BUG-A-43 (critical): "pending start" lock file. Held by the dashboard
 * route between `spawn()` and the child acquiring the real `sender.pid`
 * lock. Two near-simultaneous POSTs that both observe `state="idle"`
 * would otherwise both spawn a child — closing this gap requires the
 * parent to atomically claim a marker BEFORE spawn so a sibling parent
 * sees it and refuses.
 *
 * The pending lock is short-lived (we expect the child to acquire the
 * real lock within seconds) and we deliberately allow it to be stolen
 * after `PENDING_LOCK_STALE_MS` so a crashed parent doesn't block
 * forever.
 */
export function senderPendingLockFile(slug: string): string {
  return join(/* turbopackIgnore: true */ campaignDir(slug), "sender.pending.lock");
}

const PENDING_LOCK_STALE_MS = 30_000;

export type LockAcquireResult =
  | { ok: true; file: string }
  | { ok: false; heldByPid: number; file: string };

class SenderLockHeldError extends Error {
  public heldByPid: number;
  constructor(info: { pid: number; file: string; raw?: string }) {
    super(`sender lock held by pid ${info.pid}`);
    this.name = "SenderLockHeldError";
    this.heldByPid = info.pid;
  }
}

export function acquireSenderLockSync(slug: string): LockAcquireResult {
  const file = senderLockFile(slug);
  try {
    acquirePidLockSync(file, { errorClass: SenderLockHeldError });
    return { ok: true, file };
  } catch (err) {
    if (err instanceof SenderLockHeldError) {
      return { ok: false, heldByPid: err.heldByPid, file };
    }
    throw err;
  }
}

export function releaseSenderLockSync(slug: string): void {
  releasePidLockSync(senderLockFile(slug));
}

export interface PendingLockResult {
  ok: boolean;
  file: string;
  /** When ok=true, the unique owner token used to identify this acquire (also written to the lock file). */
  ownerToken?: string;
  /** When ok=false, the pid currently holding the pending lock, if known. */
  heldByPid?: number;
  /** When ok=false, ms since the held lock was written (helps callers decide whether to wait or surface an error). */
  ageMs?: number;
}

interface PendingLockPayload {
  pid: number;
  ts: number;
  /** C#9: unique-per-acquire token, stored after pid+ts. May be missing
   *  on payloads written by older builds. */
  token: string | null;
}

function parsePendingLockPayload(file: string): PendingLockPayload | null {
  try {
    const raw = readFileSync(/* turbopackIgnore: true */ file, "utf8").trim();
    if (!raw) return null;
    // Format: "<pid> <epochMs> [token]" — same shape as the live sender.pid file
    // for parser reuse, but stored in a distinct path so we never confuse
    // pending claims with held locks. The optional third field is the
    // C#9 unique owner token.
    const parts = raw.split(/\s+/);
    const [pidStr, tsStr, tokenStr] = parts;
    const pid = Number(pidStr);
    const ts = Number(tsStr);
    if (!Number.isFinite(pid) || pid <= 0) return null;
    return {
      pid,
      ts: Number.isFinite(ts) ? ts : 0,
      token: tokenStr ? tokenStr : null,
    };
  } catch {
    return null;
  }
}

/**
 * BUG-A-43: atomically claim the pending-start slot for `slug`. Should be
 * called by the parent (dashboard route) BEFORE `spawn()`. Returns
 * `{ok:true}` only if no other live parent is mid-spawn for this slug.
 *
 * The pending lock is automatically considered stale after
 * `PENDING_LOCK_STALE_MS` so a crashed parent doesn't permanently block.
 *
 * Callers MUST release via `releaseSenderPendingLockSync` once the child
 * has acquired the live lock OR if the spawn failed.
 *
 * C#9: every acquire mints a fresh owner token. Same-PID re-entry is
 * only allowed when the caller re-presents the SAME token; this stops
 * two same-process dashboard requests from both seeing the first
 * request's pending lock as their own and double-spawning.
 */
export function acquireSenderPendingLockSync(slug: string): PendingLockResult {
  const file = senderPendingLockFile(slug);
  mkdirSync(dirname(/* turbopackIgnore: true */ file), { recursive: true });
  const ownerToken = randomBytes(8).toString("hex");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(/* turbopackIgnore: true */ file, "wx");
      try {
        writeSync(fd, `${process.pid} ${Date.now()} ${ownerToken}\n`);
      } finally {
        closeSync(fd);
      }
      return { ok: true, file, ownerToken };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
    }
    // EEXIST: inspect existing payload. If stale (older than
    // PENDING_LOCK_STALE_MS) OR unparseable, steal the slot. Otherwise
    // refuse — a sibling parent (or a sibling request in the same
    // process) is mid-spawn.
    const payload = parsePendingLockPayload(file);
    if (!payload) {
      try { unlinkSync(/* turbopackIgnore: true */ file); } catch { /* race: already gone */ }
      continue;
    }
    // C#9: same-PID re-entry is NOT idempotent unless the caller
    // re-presents the matching owner token (which a sibling acquire
    // doesn't have). The previous "same pid → ok" rule let two
    // near-simultaneous requests in the same Node process both pass.
    const ageMs = Date.now() - payload.ts;
    if (ageMs > PENDING_LOCK_STALE_MS) {
      try { unlinkSync(/* turbopackIgnore: true */ file); } catch { /* swallow */ }
      continue;
    }
    return { ok: false, file, heldByPid: payload.pid, ageMs };
  }
  // Both attempts lost the race.
  const payload = parsePendingLockPayload(file);
  return {
    ok: false,
    file,
    heldByPid: payload?.pid ?? -1,
    ageMs: payload ? Date.now() - payload.ts : undefined,
  };
}

/**
 * Best-effort release of the pending-start lock. Only deletes the file
 * when its recorded pid matches `process.pid` AND (when supplied) its
 * recorded owner token matches the one the caller received from
 * `acquireSenderPendingLockSync`, so a slow caller can't unlink another
 * caller's pending lock.
 */
export function releaseSenderPendingLockSync(slug: string, ownerToken?: string): void {
  const file = senderPendingLockFile(slug);
  try {
    if (!existsSync(/* turbopackIgnore: true */ file)) return;
    const payload = parsePendingLockPayload(file);
    if (!payload) return;
    if (payload.pid !== process.pid) return;
    // C#9 (rescue follow-up): if the on-disk payload carries a token
    // (i.e. it was written by post-fix code), the caller MUST present
    // a matching token. A missing/wrong token from the caller cannot
    // unlink someone else's claim. Legacy tokenless payloads fall back
    // to pid-equality so we don't strand pre-existing locks.
    if (payload.token) {
      if (!ownerToken || payload.token !== ownerToken) return;
    }
    unlinkSync(/* turbopackIgnore: true */ file);
  } catch {
    /* best-effort */
  }
}

export async function ensureCampaignDir(slug: string): Promise<void> {
  await fs.mkdir(/* turbopackIgnore: true */ campaignDir(slug), { recursive: true });
}
