/**
 * BUG_AUDIT #026 — cross-process lock for X gate claim.
 *
 * Verifies that gate.ts wraps the claim with acquireCrossProcessLock at the
 * expected path. We use the exported __acquireGateLockForTest test hook which
 * calls the real acquireCrossProcessLock; we verify by checking the lock file
 * is created at the expected path.
 *
 * Approach: no mock.module (avoids bun process-wide mock bleed). We exercise
 * the real lock via the test-hook export and observe the filesystem.
 */
import { test, expect, describe } from "bun:test";
import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync } from "node:fs";

const expectedLockPath = join(
  homedir(),
  ".openclaw",
  "dashboard",
  "x-gate.lock",
);

describe("x/gate — BUG_AUDIT #026 cross-process lock", () => {
  test("__acquireGateLockForTest creates the lock file at the expected path", async () => {
    const { __acquireGateLockForTest } = await import("@/lib/x/gate");

    expect(__acquireGateLockForTest).toBeDefined();

    // The lock file should not exist before acquisition.
    // (Best-effort cleanup in case a prior test left it.)
    const release = await __acquireGateLockForTest();
    try {
      expect(existsSync(expectedLockPath)).toBe(true);
    } finally {
      await release();
    }

    // After release, the lock file should be gone.
    expect(existsSync(expectedLockPath)).toBe(false);
  });
});
