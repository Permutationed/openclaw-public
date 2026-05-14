import { closeSync, mkdirSync, openSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

/**
 * A function that releases the cross-process lock.
 */
export type LockRelease = () => Promise<void>;

/**
 * Acquire an O_EXCL–based cross-process advisory lock at `path`.
 *
 * - Creates the parent directory if needed (`mkdirSync` with `recursive: true`).
 * - Polls every `pollMs` ms (default 25) until either the lock is acquired
 *   or `timeoutMs` ms (default 30000) have elapsed.
 * - Returns a `LockRelease` function that closes the fd and unlinks the file.
 *
 * Throws with a message containing "lock timeout" if the deadline is exceeded.
 */
export async function acquireCrossProcessLock(
  path: string,
  opts?: { timeoutMs?: number; pollMs?: number },
): Promise<LockRelease> {
  const timeoutMs = opts?.timeoutMs ?? 30_000;
  const pollMs = opts?.pollMs ?? 25;
  const deadline = Date.now() + timeoutMs;

  // Ensure parent directory exists on first attempt.
  mkdirSync(dirname(path), { recursive: true });

  while (true) {
    try {
      // O_EXCL: fail atomically if the file already exists.
      const fd = openSync(path, "wx");

      const release: LockRelease = async () => {
        try {
          closeSync(fd);
        } catch {
          /* ignore double-close */
        }
        try {
          unlinkSync(path);
        } catch {
          /* best-effort; another process may have stolen it */
        }
      };

      return release;
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "EEXIST") throw err;
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `acquireCrossProcessLock: lock timeout waiting for ${path}`,
      );
    }

    await new Promise<void>((r) => setTimeout(r, pollMs));
  }
}
