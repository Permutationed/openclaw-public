import { promises as fsp } from "node:fs";
import { dirname, join } from "node:path";
import { env } from "@/lib/env";
import { acquireCrossProcessLock } from "@/lib/cross-process-lock";

/**
 * Per-key async mutex. Two requests racing on the same JSONL file in a
 * single Node process serialize through this. The lock survives any awaits
 * inside the critical section.
 */
const locks = new Map<string, Promise<void>>();

export async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Track the actual promise stored in the map so cleanup can compare against
  // the same reference. The previous implementation compared against `next`,
  // which never matched the stored chained promise — leaking entries forever.
  const chained = prev.then(() => next);
  locks.set(key, chained);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    // Clean up if nothing chained behind us.
    if (locks.get(key) === chained) locks.delete(key);
  }
}

/**
 * Test-only accessor for the lock map size. Not part of the public API.
 */
export function __getLocksMapSize(): number {
  return locks.size;
}

/**
 * BUG_AUDIT #031 — cross-process lock for X-likes draft transitions.
 *
 * Wraps both an in-process mutex (existing `withLock` semantics) AND a
 * file-based `acquireCrossProcessLock` so concurrent processes cannot race on
 * read-check-write cycles against the same JSONL key.
 *
 * Lock path: `~/.openclaw/dashboard/xlocks/<safeKey>.lock`
 * Key is sanitized with `replace(/[^A-Za-z0-9._-]/g, "_")` to prevent
 * path-traversal attacks.
 */
export async function withCrossProcessLock<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const safeKey = key.replace(/[^A-Za-z0-9._-]/g, "_");
  const lockPath = join(
    env.HOME,
    ".openclaw",
    "dashboard",
    "xlocks",
    `${safeKey}.lock`,
  );

  const xpRelease = await acquireCrossProcessLock(lockPath);
  try {
    return await withLock(key, fn);
  } finally {
    await xpRelease();
  }
}

/**
 * Atomic write: tmp file + rename. Avoids torn files on crash mid-write.
 * Caller is responsible for ensuring the target directory exists.
 */
export async function writeFileAtomic(path: string, data: string): Promise<void> {
  await fsp.mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, path);
}
