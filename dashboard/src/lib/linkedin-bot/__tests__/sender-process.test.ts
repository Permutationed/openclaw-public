import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { startDetachedSender } from "../sender-process";
import {
  releaseSenderPendingLockSync,
  senderPendingLockFile,
} from "../sender-lock";

/**
 * BUG-A-43 (critical): two near-simultaneous POSTs to
 * /api/linkedin/campaigns/[slug]/sender both observed `state==="idle"`
 * and both invoked `startDetachedSender` → `spawn()`. The parent never
 * held the per-slug sender lock, so both children raced for it.
 *
 * Fix: parent claims `sender.pending.lock` before spawn. The sibling
 * parent sees the marker and `startDetachedSender` returns
 * `{ok:false, reason:"pending_spawn"}` instead of spawning a doomed
 * second child.
 */
describe("BUG-A-43: startDetachedSender refuses spawn when pending lock is held", () => {
  const SLUG = "test-detached-pending-a43";
  const dir = join(env.CAMPAIGNS_DIR, SLUG);
  const pendingFile = senderPendingLockFile(SLUG);

  beforeEach(async () => {
    try { await fs.rm(dir, { recursive: true, force: true }); } catch {}
    await fs.mkdir(dir, { recursive: true });
  });
  afterEach(async () => {
    try { await fs.rm(dir, { recursive: true, force: true }); } catch {}
  });

  test("when a foreign parent holds a fresh pending lock, second start returns ok:false reason='pending_spawn'", async () => {
    // Simulate Parent-A having written its pending claim with a live
    // foreign pid (PID 1 = launchd) and a recent timestamp.
    writeFileSync(pendingFile, `1 ${Date.now() - 500}\n`, "utf8");

    // Parent-B (this process) attempts to spawn — must refuse without
    // calling spawn().
    const result = await startDetachedSender(SLUG, {
      perDay: 20,
      jitterMinutes: 20,
      quietHoursLocal: "22-7",
      connectOnly: true,
      dryRun: true,
      burstTotal: 0,
      burstWindowMinutes: 0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("pending_spawn");
      expect(result.heldByPid).toBe(1);
    }
    // The pending lock from Parent-A must still be present (we did NOT
    // overwrite it).
    expect(existsSync(pendingFile)).toBe(true);
    fs.unlink(pendingFile).catch(() => {});
  });

  test("C#9: same-PID pending lock REFUSES a sibling caller without the owner token", async () => {
    // C#9 (was BUG-A-43): pre-writing our own pid to the pending lock
    // used to let a sibling acquire succeed via "same-pid re-entry",
    // which is exactly the failure mode that allowed two near-
    // simultaneous dashboard POSTs in the same process to both pass
    // through and double-spawn the sender. The fix: same-PID re-entry
    // is no longer idempotent — every acquire mints a fresh owner
    // token, and a sibling caller doesn't have it.
    writeFileSync(pendingFile, `${process.pid} ${Date.now()} cafef00d11112222\n`, "utf8");
    const { acquireSenderPendingLockSync } = await import("../sender-lock");
    const r = acquireSenderPendingLockSync(SLUG);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.heldByPid).toBe(process.pid);
    fs.unlink(pendingFile).catch(() => {});
  });
});
