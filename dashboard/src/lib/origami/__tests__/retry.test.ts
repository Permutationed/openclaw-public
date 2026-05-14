import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { withRetry, RetryableError } from "../retry";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

async function flush() {
  // Run microtasks then advance timers.
  await Promise.resolve();
  await vi.runAllTimersAsync();
}

describe("withRetry", () => {
  test("returns immediately on success (no retry)", async () => {
    const fn = vi.fn(async () => "ok");
    const promise = withRetry(fn, { maxAttempts: 3, baseDelayMs: 100 });
    await flush();
    expect(await promise).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  test("retries on RetryableError, succeeds on second attempt", async () => {
    let attempts = 0;
    const fn = vi.fn(async () => {
      attempts++;
      if (attempts < 2) throw new RetryableError("temporary", { status: 429 });
      return "ok";
    });
    const promise = withRetry(fn, { maxAttempts: 3, baseDelayMs: 100, jitter: false });
    await flush();
    expect(await promise).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  test("gives up after maxAttempts and throws the last error", async () => {
    const err = new RetryableError("rate limited", { status: 429 });
    const fn = vi.fn(async () => { throw err; });
    const promise = withRetry(fn, { maxAttempts: 3, baseDelayMs: 100, jitter: false }).catch((e) => e);
    await flush();
    expect(await promise).toBe(err);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  test("non-retryable errors abort immediately", async () => {
    const err = new Error("syntax");
    const fn = vi.fn(async () => { throw err; });
    const promise = withRetry(fn, { maxAttempts: 5, baseDelayMs: 100 }).catch((e) => e);
    await flush();
    expect(await promise).toBe(err);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  test("exponential backoff doubles between attempts (no jitter)", async () => {
    const startedAt: number[] = [];
    const startTime = Date.now();
    const fn = vi.fn(async () => {
      startedAt.push(Date.now() - startTime);
      throw new RetryableError("nope", { status: 500 });
    });
    const promise = withRetry(fn, { maxAttempts: 3, baseDelayMs: 100, jitter: false }).catch(() => null);
    await flush();
    await promise;
    // Attempt 1 at t=0, attempt 2 at ~100ms, attempt 3 at ~300ms (100+200).
    expect(startedAt[0]).toBe(0);
    expect(startedAt[1]).toBe(100);
    expect(startedAt[2]).toBe(300);
  });

  test("respects Retry-After (seconds) on RetryableError", async () => {
    const startedAt: number[] = [];
    const startTime = Date.now();
    let calls = 0;
    const fn = vi.fn(async () => {
      startedAt.push(Date.now() - startTime);
      calls++;
      if (calls === 1) throw new RetryableError("rate", { status: 429, retryAfterMs: 2500 });
      return "ok";
    });
    const promise = withRetry(fn, { maxAttempts: 3, baseDelayMs: 100, jitter: false });
    await flush();
    expect(await promise).toBe("ok");
    // Second attempt should fire at 2500ms (Retry-After), not the default 100ms.
    expect(startedAt[1]).toBe(2500);
  });
});
