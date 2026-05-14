import { describe, expect, test } from "bun:test";
import { __getLocksMapSize, withLock } from "../locks";

describe("withLock", () => {
  test("serializes 100 concurrent calls on the same key (monotonic completion order)", async () => {
    const key = `serialize-${Math.random().toString(36).slice(2)}`;
    const completions: number[] = [];
    let entered = 0;
    let inside = 0;
    let maxConcurrent = 0;

    const tasks = Array.from({ length: 100 }, (_, i) =>
      withLock(key, async () => {
        inside++;
        if (inside > maxConcurrent) maxConcurrent = inside;
        // Yield to the microtask queue a few times to give other callers
        // a chance to violate mutual exclusion if the lock is broken.
        const order = entered++;
        await Promise.resolve();
        await Promise.resolve();
        completions.push(i);
        inside--;
        return order;
      }),
    );

    const results = await Promise.all(tasks);

    // Mutual exclusion: at most one task is inside the critical section at a time.
    expect(maxConcurrent).toBe(1);
    // Completions happen in the order tasks were dispatched (FIFO chain).
    expect(completions).toEqual(results);
    expect(completions).toEqual(Array.from({ length: 100 }, (_, i) => i));
  });

  test("cleans up the lock map after all callers complete", async () => {
    const key = `cleanup-${Math.random().toString(36).slice(2)}`;
    const sizeBefore = __getLocksMapSize();

    await Promise.all([
      withLock(key, async () => "a"),
      withLock(key, async () => "b"),
      withLock(key, async () => "c"),
    ]);

    // Allow any trailing microtasks (cleanup runs in finally) to settle.
    await Promise.resolve();
    await Promise.resolve();

    expect(__getLocksMapSize()).toBe(sizeBefore);
  });

  test("cleans up the lock map even when fn throws", async () => {
    const key = `throws-${Math.random().toString(36).slice(2)}`;
    const sizeBefore = __getLocksMapSize();

    await expect(
      withLock(key, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    // Subsequent caller should also clean up.
    const result = await withLock(key, async () => "ok");
    expect(result).toBe("ok");

    await Promise.resolve();
    await Promise.resolve();

    expect(__getLocksMapSize()).toBe(sizeBefore);
  });

  test("distinct keys do not share a lock and all clean up", async () => {
    const sizeBefore = __getLocksMapSize();
    const keys = Array.from({ length: 25 }, (_, i) => `multi-${i}-${Math.random().toString(36).slice(2)}`);

    await Promise.all(
      keys.flatMap((k) => [
        withLock(k, async () => k),
        withLock(k, async () => k),
      ]),
    );

    await Promise.resolve();
    await Promise.resolve();

    expect(__getLocksMapSize()).toBe(sizeBefore);
  });
});
