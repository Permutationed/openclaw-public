/**
 * BUG_AUDIT #031 — cross-process lock for X-likes draft transitions.
 *
 * Tests:
 * 1. withCrossProcessLock creates the lock file at the expected sanitized path.
 * 2. Two concurrent withCrossProcessLock("k", ...) calls in the same process
 *    serialize and produce ordered output.
 *
 * Approach: no mock.module (avoids bun process-wide mock bleed). We use the
 * real acquireCrossProcessLock and observe filesystem state.
 */
import { test, expect, describe } from "bun:test";
import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { withCrossProcessLock } from "@/lib/x/locks";

function expectedLockPath(key: string): string {
  const safeKey = key.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(homedir(), ".openclaw", "dashboard", "xlocks", `${safeKey}.lock`);
}

describe("x/locks — BUG_AUDIT #031 withCrossProcessLock", () => {
  test("creates lock file at expected sanitized path for simple key", async () => {
    const key = "foo";
    const lockPath = expectedLockPath(key);

    let sawLockFile = false;
    await withCrossProcessLock(key, async () => {
      sawLockFile = existsSync(lockPath);
      return "done";
    });

    expect(sawLockFile).toBe(true);
    // After completion, lock file should be gone.
    expect(existsSync(lockPath)).toBe(false);
  });

  test("sanitizes unsafe key characters — lock path uses only safe chars", async () => {
    const key = "my/key:with?unsafe<chars>";
    const lockPath = expectedLockPath(key);

    let sawLockFile = false;
    await withCrossProcessLock(key, async () => {
      sawLockFile = existsSync(lockPath);
      return "done";
    });

    expect(sawLockFile).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  test("returns the fn result", async () => {
    const result = await withCrossProcessLock("retval-test", async () => 42);
    expect(result).toBe(42);
  });
});

describe("x/locks — withCrossProcessLock serializes concurrent callers (same process)", () => {
  test("two concurrent calls on same key are ordered", async () => {
    const events: string[] = [];

    const aP = withCrossProcessLock("serial-k2", async () => {
      events.push("A-enter");
      await new Promise((r) => setTimeout(r, 40));
      events.push("A-exit");
      return "a";
    });

    // Give A time to enter the in-process mutex.
    await new Promise((r) => setTimeout(r, 5));

    const bP = withCrossProcessLock("serial-k2", async () => {
      events.push("B-enter");
      return "b";
    });

    const [rA, rB] = await Promise.all([aP, bP]);
    expect(rA).toBe("a");
    expect(rB).toBe("b");
    expect(events.indexOf("A-exit")).toBeLessThan(events.indexOf("B-enter"));
  });
});
