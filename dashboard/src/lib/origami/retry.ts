// Exponential-backoff retry. Only RetryableError (or thrown errors marked
// `.retryable = true`) trigger a retry — everything else throws immediately
// so we don't paper over real bugs.

export interface RetryOptions {
  /** Total attempts including the first. Default 3. */
  maxAttempts?: number;
  /** Base backoff in ms. Doubled per attempt. Default 250. */
  baseDelayMs?: number;
  /** Add ±25% random jitter to each delay. Default true. */
  jitter?: boolean;
  /**
   * Outer abort signal. When fired, an in-flight backoff sleep is cancelled
   * and the abort error propagates immediately rather than being retried as
   * a transient failure. The caller's `fn` is responsible for honoring the
   * same signal during its own work.
   */
  signal?: AbortSignal;
  /**
   * Callback for surfacing partial usage from retried attempts. Invoked
   * once per failed attempt that carries `costMeasurement` metadata so the
   * caller can attribute spend even on attempts that ultimately threw.
   */
  onRetryableUsage?: (usage: unknown) => void;
}

export class RetryableError extends Error {
  readonly retryable = true;
  readonly status?: number;
  /** Server-supplied delay (ms). Overrides exponential backoff for the next attempt. */
  readonly retryAfterMs?: number;
  /**
   * Optional usage / cost metadata from a paid request that returned a
   * retryable failure (e.g. malformed JSON content on a 200 response).
   * `withRetry` surfaces this via `onRetryableUsage` so the caller can
   * record cost for the failed attempt before the eventual retry succeeds.
   */
  readonly costMeasurement?: unknown;

  constructor(
    message: string,
    opts: { status?: number; retryAfterMs?: number; cause?: unknown; costMeasurement?: unknown } = {},
  ) {
    super(message);
    this.name = "RetryableError";
    this.status = opts.status;
    this.retryAfterMs = opts.retryAfterMs;
    this.costMeasurement = opts.costMeasurement;
    if (opts.cause !== undefined) (this as unknown as { cause: unknown }).cause = opts.cause;
  }
}

/**
 * Sentinel for caller-aborted requests. Distinct from `RetryableError` so
 * `withRetry` can short-circuit and so callers can distinguish "we got
 * cancelled" from "the upstream timed out". Carries the original abort
 * `reason` when one was supplied.
 */
export class AbortedError extends Error {
  readonly aborted = true;
  readonly reason?: unknown;
  constructor(message = "aborted", opts: { reason?: unknown; cause?: unknown } = {}) {
    super(message);
    this.name = "AbortedError";
    this.reason = opts.reason;
    if (opts.cause !== undefined) (this as unknown as { cause: unknown }).cause = opts.cause;
  }
}

function isRetryable(err: unknown): err is RetryableError {
  if (err instanceof RetryableError) return true;
  if (typeof err === "object" && err !== null && (err as { retryable?: unknown }).retryable === true) {
    return true;
  }
  return false;
}

function computeDelay(attempt: number, base: number, jitter: boolean): number {
  // attempt is 0-indexed: 0 → base, 1 → 2×base, 2 → 4×base.
  const raw = base * 2 ** attempt;
  if (!jitter) return raw;
  const jitterFactor = 1 + (Math.random() * 0.5 - 0.25); // ±25%
  return Math.max(0, Math.round(raw * jitterFactor));
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 250;
  const jitter = opts.jitter ?? true;
  const signal = opts.signal;

  if (signal?.aborted) {
    throw new AbortedError("aborted before first attempt", { reason: signal.reason });
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      // Caller cancellation always propagates immediately — never retried.
      if (err instanceof AbortedError) throw err;
      if (signal?.aborted) {
        throw new AbortedError("aborted during attempt", { reason: signal.reason, cause: err });
      }
      if (!isRetryable(err)) throw err;

      // Surface usage data from a paid-but-failed attempt before we sleep
      // for the next try. Wrapped in try/catch so a callback bug can't
      // mask the underlying error.
      const usage = (err as RetryableError).costMeasurement;
      if (usage !== undefined && opts.onRetryableUsage) {
        try { opts.onRetryableUsage(usage); } catch { /* swallow */ }
      }

      const isLastAttempt = attempt === maxAttempts - 1;
      if (isLastAttempt) throw err;
      const serverDelay = (err as RetryableError).retryAfterMs;
      const delayMs = serverDelay !== undefined ? serverDelay : computeDelay(attempt, baseDelayMs, jitter);
      await abortableSleep(delayMs, signal);
    }
  }
  // Unreachable in practice — the loop either returns or throws.
  throw lastErr ?? new Error("withRetry: exhausted attempts with no error");
}

/**
 * Sleep that resolves either when the timer fires or when the supplied
 * abort signal becomes aborted, in which case it throws `AbortedError`.
 * Cleans up both the timer and the listener so we don't leak.
 */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) {
    return Promise.reject(new AbortedError("aborted during backoff", { reason: signal.reason }));
  }
  return new Promise<void>((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new AbortedError("aborted during backoff", { reason: signal.reason }));
    };
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
