import { describe, test, expect } from "vitest";
import { pLimit } from "../limit";

function defer<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("pLimit", () => {
  test("never exceeds N concurrent in flight under contention", async () => {
    const limit = pLimit(3);
    let inFlight = 0;
    let peak = 0;
    const tasks = Array.from({ length: 20 }, (_, i) =>
      limit(async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return i;
      }),
    );
    const results = await Promise.all(tasks);
    expect(results).toHaveLength(20);
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBe(3); // we did saturate
  });

  test("propagates thrown errors and continues draining the queue", async () => {
    const limit = pLimit(2);
    const ok = await limit(async () => 42);
    expect(ok).toBe(42);
    await expect(limit(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    const ok2 = await limit(async () => 7);
    expect(ok2).toBe(7);
  });

  test("FIFO ordering of queued tasks", async () => {
    const limit = pLimit(1);
    const order: number[] = [];
    const a = defer();
    const b = defer();
    const c = defer();
    const t1 = limit(async () => { await a.promise; order.push(1); });
    const t2 = limit(async () => { await b.promise; order.push(2); });
    const t3 = limit(async () => { await c.promise; order.push(3); });
    a.resolve(); await t1;
    b.resolve(); await t2;
    c.resolve(); await t3;
    expect(order).toEqual([1, 2, 3]);
  });

  test("activeCount + pendingCount accessors", async () => {
    const limit = pLimit(2);
    const d1 = defer<number>();
    const d2 = defer<number>();
    const d3 = defer<number>();
    const p1 = limit(async () => d1.promise);
    const p2 = limit(async () => d2.promise);
    const p3 = limit(async () => d3.promise);
    // After microtask flush the first two tasks start; the third sits in queue.
    await new Promise((r) => setImmediate(r));
    expect(limit.activeCount).toBe(2);
    expect(limit.pendingCount).toBe(1);
    d1.resolve(1); await p1;
    d2.resolve(2); await p2;
    d3.resolve(3); await p3;
    expect(limit.activeCount).toBe(0);
    expect(limit.pendingCount).toBe(0);
  });

  test("rejects invalid n (must be positive integer)", () => {
    expect(() => pLimit(0)).toThrow();
    expect(() => pLimit(-1)).toThrow();
    expect(() => pLimit(1.5)).toThrow();
  });
});
