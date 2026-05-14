import { test, expect, describe, afterEach } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, unlinkSync } from "node:fs";
import { acquireCrossProcessLock } from "../cross-process-lock";

// Helpers to generate unique paths per test
function lockPath(label: string): string {
  return join(
    tmpdir(),
    `cpl-test-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}.lock`,
  );
}

describe("acquireCrossProcessLock", () => {
  const cleanups: string[] = [];

  afterEach(() => {
    for (const p of cleanups) {
      try {
        if (existsSync(p)) unlinkSync(p);
      } catch {
        /* best-effort */
      }
    }
    cleanups.length = 0;
  });

  test("serializes two concurrent acquirers — ordering [A-enter, A-exit, B-enter]", async () => {
    const path = lockPath("serialize");
    cleanups.push(path);

    const events: string[] = [];

    // A acquires first, holds for 50ms
    const aP = acquireCrossProcessLock(path).then(async (release) => {
      events.push("A-enter");
      await new Promise((r) => setTimeout(r, 50));
      events.push("A-exit");
      await release();
    });

    // B starts 5ms after A — A should already hold the lock
    await new Promise((r) => setTimeout(r, 5));
    const bP = acquireCrossProcessLock(path).then(async (release) => {
      events.push("B-enter");
      await release();
    });

    await Promise.all([aP, bP]);

    expect(events.indexOf("A-enter")).toBeLessThan(events.indexOf("A-exit"));
    expect(events.indexOf("A-exit")).toBeLessThan(events.indexOf("B-enter"));
  });

  test("timeout throws with message containing 'lock timeout'", async () => {
    const path = lockPath("timeout");
    cleanups.push(path);

    // Holder acquires and never releases within the test budget
    const holderRelease = await acquireCrossProcessLock(path);

    try {
      await expect(
        acquireCrossProcessLock(path, { timeoutMs: 150, pollMs: 20 }),
      ).rejects.toThrow(/lock timeout/);
    } finally {
      await holderRelease();
    }
  });

  test("release closes fd and removes lock file", async () => {
    const path = lockPath("release");
    cleanups.push(path);

    const release = await acquireCrossProcessLock(path);
    expect(existsSync(path)).toBe(true);
    await release();
    expect(existsSync(path)).toBe(false);
  });

  test("lock is re-acquirable after release", async () => {
    const path = lockPath("reacquire");
    cleanups.push(path);

    const r1 = await acquireCrossProcessLock(path);
    await r1();

    const r2 = await acquireCrossProcessLock(path);
    expect(existsSync(path)).toBe(true);
    await r2();
    expect(existsSync(path)).toBe(false);
  });

  test("creates parent directories automatically", async () => {
    const path = join(
      tmpdir(),
      `cpl-deep-${Date.now()}`,
      "nested",
      "sub",
      "lock.lock",
    );
    cleanups.push(path);

    const release = await acquireCrossProcessLock(path);
    expect(existsSync(path)).toBe(true);
    await release();
  });
});
