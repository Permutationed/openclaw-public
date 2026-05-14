import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { promises as fs, constants as fsConstants } from "node:fs";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  acquireSenderLockSync,
  acquireSenderPendingLockSync,
  releaseSenderLockSync,
  releaseSenderPendingLockSync,
  senderLockFile,
  senderPendingLockFile,
} from "../sender-lock";
import { env } from "@/lib/env";
import { join } from "node:path";

const SLUG = "test-lock-slug";
const file = senderLockFile(SLUG);
const dir = join(env.CAMPAIGNS_DIR, SLUG);

async function clean() {
  try { await fs.rm(dir, { recursive: true, force: true }); } catch {}
}

describe("sender-lock (BUG #8 cross-process lock)", () => {
  beforeEach(async () => {
    await clean();
    await fs.mkdir(dir, { recursive: true });
  });
  afterEach(clean);

  test("acquireSenderLockSync writes our pid", () => {
    const r = acquireSenderLockSync(SLUG);
    expect(r.ok).toBe(true);
    expect(existsSync(file)).toBe(true);
    releaseSenderLockSync(SLUG);
  });

  test("re-acquire by same pid succeeds", () => {
    expect(acquireSenderLockSync(SLUG).ok).toBe(true);
    expect(acquireSenderLockSync(SLUG).ok).toBe(true);
    releaseSenderLockSync(SLUG);
  });

  test("foreign live pid blocks acquire", () => {
    // Use a known-live pid (PID 1 / launchd is always alive on macOS).
    writeFileSync(file, "1", "utf8");
    const r = acquireSenderLockSync(SLUG);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.heldByPid).toBe(1);
    }
    // cleanup the bogus lock manually since release won't (not our pid)
    fs.unlink(file).catch(() => {});
  });

  test("stale pid (dead process) is overwritten", () => {
    // PID 999999 should be unlikely to exist.
    writeFileSync(file, "999999", "utf8");
    const r = acquireSenderLockSync(SLUG);
    expect(r.ok).toBe(true);
    releaseSenderLockSync(SLUG);
  });

  test("releaseSenderLockSync only deletes own lock", () => {
    writeFileSync(file, "1", "utf8"); // foreign pid
    releaseSenderLockSync(SLUG);
    expect(existsSync(file)).toBe(true); // not deleted
    fs.unlink(file).catch(() => {});
  });

  // O_EXCL regression: two concurrent acquires can't both succeed when the
  // file is absent.
  test("O_EXCL prevents two acquires from both succeeding when file is absent", async () => {
    // Pre-condition: lock file does not exist.
    expect(existsSync(file)).toBe(false);

    const r1 = acquireSenderLockSync(SLUG);
    expect(r1.ok).toBe(true);

    // Simulate a concurrent foreign-pid acquire by writing a different pid
    // INTO the file via O_EXCL itself. Since the file now exists, a second
    // acquire from THIS process is treated as same-pid (idempotent OK).
    // The interesting case: a fresh acquire would not race with our write
    // because the wx open atomically fails when the file exists. Verify
    // by attempting to manually claim with O_EXCL.
    const { openSync, closeSync } = await import("node:fs");
    expect(() => {
      const fd = openSync(file, "wx");
      closeSync(fd);
    }).toThrow(/EEXIST/);
    releaseSenderLockSync(SLUG);
  });

  // BUG-A1-3: a previous version hardcoded Linux numeric values for O_CREAT
  // (0o100) and O_EXCL (0o200) which are wrong on macOS where
  // O_CREAT=0o1000 and O_EXCL=0o4000. This regression test asserts the
  // platform-correct flags from fs.constants are non-zero AND that the
  // helper actually creates a fresh lock file on this platform.
  test("BUG-A1-3 follow-up: atomic create works on the running platform", () => {
    expect(typeof fsConstants.O_CREAT).toBe("number");
    expect(typeof fsConstants.O_EXCL).toBe("number");
    expect(fsConstants.O_CREAT).toBeGreaterThan(0);
    expect(fsConstants.O_EXCL).toBeGreaterThan(0);

    // Acquire on a fresh slug — file MUST be created.
    const freshSlug = `regression-A1-3-${Date.now()}`;
    const r = acquireSenderLockSync(freshSlug);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(existsSync(r.file)).toBe(true);
    }
    releaseSenderLockSync(freshSlug);
  });

  // The atomic-create primitive prevents two near-simultaneous acquires from
  // both winning. Approximation here: simulate a foreign live PID was
  // written between attempts and verify the second acquire LOSES (not wins).
  test("BUG-A1-3 follow-up: a present foreign live lock causes second acquire to lose, not silently overwrite", () => {
    const freshSlug = `regression-A1-3-race-${Date.now()}`;
    const r1 = acquireSenderLockSync(freshSlug);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    // Simulate a different process's PID landing in the file.
    writeFileSync(r1.file, "1", "utf8"); // PID 1 = launchd, always alive
    const r2 = acquireSenderLockSync(freshSlug);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.heldByPid).toBe(1);
    }
    // Manual cleanup — release won't free a non-our-pid lock.
    fs.unlink(r1.file).catch(() => {});
  });
});

/**
 * BUG-A-43 (critical): the dashboard route checked `state==="idle"` then
 * called `spawn()` without holding the per-slug sender lock. Two
 * concurrent POSTs both observed idle and both spawned children, racing
 * for the real lock — the loser exited 1 with no operator feedback and the
 * winner could double-send. Fix: parent claims a `sender.pending.lock`
 * marker BEFORE spawn so a sibling parent sees it and refuses.
 */
describe("BUG-A-43: parent-owned pending-start lock prevents concurrent spawns", () => {
  const SLUG_PEND = "test-lock-slug-pending";
  const dirP = join(env.CAMPAIGNS_DIR, SLUG_PEND);
  const pendingFile = senderPendingLockFile(SLUG_PEND);

  beforeEach(async () => {
    try { await fs.rm(dirP, { recursive: true, force: true }); } catch {}
    await fs.mkdir(dirP, { recursive: true });
  });
  afterEach(async () => {
    try { await fs.rm(dirP, { recursive: true, force: true }); } catch {}
  });

  test("first acquire succeeds and writes parent pid + epoch + ownerToken", () => {
    const r = acquireSenderPendingLockSync(SLUG_PEND);
    expect(r.ok).toBe(true);
    expect(existsSync(pendingFile)).toBe(true);
    const raw = readFileSync(pendingFile, "utf8").trim();
    const [pidStr, tsStr, tokenStr] = raw.split(/\s+/);
    expect(Number(pidStr)).toBe(process.pid);
    expect(Number(tsStr)).toBeGreaterThan(0);
    // C#9: the on-disk payload now includes the owner token.
    expect(tokenStr).toBeTruthy();
    expect(tokenStr).toMatch(/^[a-f0-9]+$/);
    // C#9 (rescue follow-up): release MUST be called with the token —
    // a tokenless release is a no-op when the payload has a token.
    releaseSenderPendingLockSync(SLUG_PEND, r.ok ? r.ownerToken : undefined);
    expect(existsSync(pendingFile)).toBe(false);
  });

  test("simulated sibling-parent claim blocks our spawn (the actual race we're fixing)", () => {
    // Simulate Parent-A having written its pending lock with a foreign,
    // recent (live-ish) parent pid. We use PID 1 (launchd, always alive)
    // and a timestamp 1 second ago — well under the stale-steal window.
    const nowMs = Date.now();
    writeFileSync(pendingFile, `1 ${nowMs - 1_000}\n`, "utf8");

    // Parent-B arrives and tries to claim — must lose.
    const r = acquireSenderPendingLockSync(SLUG_PEND);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.heldByPid).toBe(1);
      expect(r.ageMs).toBeGreaterThan(0);
    }
    // Cleanup — release won't free a foreign-pid pending lock.
    fs.unlink(pendingFile).catch(() => {});
  });

  test("stale pending lock (older than 30s) is stolen", () => {
    const nowMs = Date.now();
    writeFileSync(pendingFile, `99999 ${nowMs - 60_000}\n`, "utf8");
    const r = acquireSenderPendingLockSync(SLUG_PEND);
    expect(r.ok).toBe(true);
    // The new payload should now have OUR pid.
    const raw = readFileSync(pendingFile, "utf8").trim();
    expect(Number(raw.split(/\s+/)[0])).toBe(process.pid);
    releaseSenderPendingLockSync(SLUG_PEND, r.ok ? r.ownerToken : undefined);
  });

  test("C#9: same-PID re-acquire WITHOUT the owner token is REFUSED", () => {
    // The original behavior treated any same-PID re-entry as success,
    // which let two near-simultaneous dashboard POSTs in the same Node
    // process both pass and double-spawn. After C#9 the second acquire
    // must fail unless the caller presents the matching token (which a
    // sibling caller never has).
    const first = acquireSenderPendingLockSync(SLUG_PEND);
    expect(first.ok).toBe(true);
    if (first.ok) expect(typeof first.ownerToken).toBe("string");

    const second = acquireSenderPendingLockSync(SLUG_PEND);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.heldByPid).toBe(process.pid);

    releaseSenderPendingLockSync(SLUG_PEND, first.ownerToken);
    expect(existsSync(pendingFile)).toBe(false);
  });

  test("C#9: release only removes the lock if the owner token matches", () => {
    const r = acquireSenderPendingLockSync(SLUG_PEND);
    expect(r.ok).toBe(true);
    expect(existsSync(pendingFile)).toBe(true);

    // Releasing with the wrong token should NOT unlink.
    releaseSenderPendingLockSync(SLUG_PEND, "deadbeef00000000");
    expect(existsSync(pendingFile)).toBe(true);

    // Correct token releases.
    releaseSenderPendingLockSync(SLUG_PEND, r.ownerToken);
    expect(existsSync(pendingFile)).toBe(false);
  });

  test("releaseSenderPendingLockSync only removes our own claim", () => {
    writeFileSync(pendingFile, `1 ${Date.now()}\n`, "utf8");
    releaseSenderPendingLockSync(SLUG_PEND);
    // Foreign pid → release is a no-op.
    expect(existsSync(pendingFile)).toBe(true);
    fs.unlink(pendingFile).catch(() => {});
  });
});
