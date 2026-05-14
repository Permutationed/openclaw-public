import { test, expect, describe, setSystemTime } from "bun:test";
import {
  rateLimitTake,
  __resetRateLimitForTests,
  __bucketCountForTests,
} from "../rate-limit";

/**
 * BUG_AUDIT #052: BUCKETS Map grew forever — a loop over unique
 * rate-limit keys (e.g. per-slug campaign-review actions) caused
 * unbounded heap growth. Each bucket now carries lastTouchedMs and a
 * sweep at the head of rateLimitTake drops idle buckets after >1h.
 */
describe("rateLimitTake idle bucket eviction", () => {
  test("evicts buckets idle longer than the TTL", () => {
    __resetRateLimitForTests();

    // Seed the map with 10,000 unique principals.
    const opts = { limit: 1, windowMs: 60_000 };
    for (let i = 0; i < 10_000; i++) {
      rateLimitTake(`key-${i}`, opts);
    }
    expect(__bucketCountForTests()).toBeGreaterThanOrEqual(10_000);

    // Fast-forward two hours past the TTL so every existing bucket is
    // eligible for eviction.
    const future = Date.now() + 2 * 60 * 60 * 1000;
    setSystemTime(new Date(future));

    try {
      // One more call should trigger the sweep at the head of rateLimitTake
      // and reap the idle buckets.
      rateLimitTake("trigger-sweep", opts);
      expect(__bucketCountForTests()).toBeLessThan(100);
    } finally {
      setSystemTime();
      __resetRateLimitForTests();
    }
  });
});
