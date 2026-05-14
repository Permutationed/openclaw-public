import {
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

export interface PidLockResult {
  ok: boolean;
  heldByPid?: number;
  file: string;
}

/**
 * Acquire `path` as a per-process PID lock via atomic O_EXCL create.
 * If the file already exists, inspect the holder PID:
 *   - alive (incl. EPERM)  → lose the race
 *   - dead (ESRCH)         → unlink and retry once
 *   - matches our PID      → idempotent re-acquire
 *
 * Uses `fs.constants` for platform-correct flag values (the literal
 * O_CREAT/O_EXCL numbers differ between Linux and macOS).
 */
/**
 * BUG_AUDIT #045 (P1): per-file reentrant depth counter (mirrors
 * pid-lock.ts). Prevents an inner reentrant release from unlinking the
 * file while an outer caller still holds it.
 */
const reentrantDepth = new Map<string, number>();

/** Test hook: clear depth state. Production code should not call this. */
export function __resetProcessLockDepthForTests(): void {
  reentrantDepth.clear();
}

export function acquirePidLockSync(path: string): PidLockResult {
  mkdirSync(dirname(path), { recursive: true });
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, flags, 0o600);
      try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
      reentrantDepth.set(path, 1);
      return { ok: true, file: path };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let raw = "";
    try { raw = readFileSync(path, "utf8").trim(); } catch { continue; }
    const pid = Number(raw);
    if (Number.isFinite(pid) && pid > 0) {
      if (pid === process.pid) {
        // BUG_AUDIT #045: reentrant — bump depth so the matching release
        // doesn't unlink early.
        reentrantDepth.set(path, (reentrantDepth.get(path) ?? 1) + 1);
        return { ok: true, file: path };
      }
      const liveness = probePidLiveness(pid);
      if (liveness !== "dead") return { ok: false, heldByPid: pid, file: path };
    }
    // BUG_AUDIT #042-style guard: re-check before unlinking so we don't
    // delete a lock another process just claimed.
    try {
      const recheck = readFileSync(path, "utf8").trim();
      if (recheck === raw) {
        unlinkSync(path);
      } else {
        // Another claimer won — let next loop iteration evaluate them.
        continue;
      }
    } catch { /* may already be gone */ }
  }
  return { ok: false, file: path };
}

/** Release a lock we own. No-op if the file vanished or was claimed by
 *  another PID; never deletes a foreign live process's lock. */
export function releasePidLockSync(path: string): void {
  try {
    if (!existsSync(path)) {
      reentrantDepth.delete(path);
      return;
    }
    const raw = readFileSync(path, "utf8").trim();
    if (Number(raw) !== process.pid) return;
    // BUG_AUDIT #045 (P1): only unlink at depth 0.
    const depth = reentrantDepth.get(path) ?? 1;
    if (depth > 1) {
      reentrantDepth.set(path, depth - 1);
      return;
    }
    reentrantDepth.delete(path);
    unlinkSync(path);
  } catch {
    /* best-effort */
  }
}

export function probePidLiveness(pid: number): "alive" | "alive_perm_denied" | "dead" {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM") return "alive_perm_denied";
    return "dead";
  }
}
