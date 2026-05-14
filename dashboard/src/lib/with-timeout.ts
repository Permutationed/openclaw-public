/**
 * Timeout / abort wrappers used across the codebase to defend against
 * stuck LLM calls, network hangs, and subprocess wedges. Stream 3 fix
 * for BUG-A5-13/14/15/18 — the recurring pattern of "external call has
 * no timeout and the worker/watcher loop hangs forever".
 */

export class TimeoutError extends Error {
  constructor(public readonly timeoutMs: number, label: string) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = "TimeoutError";
  }
}

/**
 * Race a promise against a timeout. If the timeout fires first, the
 * returned promise rejects with `TimeoutError` and the underlying
 * promise's outcome is dropped (the caller is responsible for any
 * additional cleanup; pass an AbortController to actually cancel I/O).
 */
export interface WithTimeoutOptions {
  /**
   * D#12: optional `AbortController` to abort on timeout. Pass the same
   * controller you used to start the underlying I/O so the SDK / fetch
   * call actually cancels (otherwise the wrapper rejects but the
   * underlying request keeps running, wasting tokens / sockets).
   */
  controller?: AbortController;
}

export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label = "operation",
  options: WithTimeoutOptions = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new TimeoutError(timeoutMs, label);
      // D#12: signal cancellation to the underlying I/O. Without this the
      // wrapper rejects but the underlying call keeps running.
      if (options.controller && !options.controller.signal.aborted) {
        try {
          options.controller.abort(err);
        } catch {
          /* abort can throw on some polyfills — never block the timeout path */
        }
      }
      reject(err);
    }, timeoutMs);
    promise.then(
      (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * fetch() wrapper that enforces a timeout via AbortController. Differs
 * from `withTimeout(fetch(...))` in that it actually cancels the
 * underlying HTTP request (no leaked sockets).
 */
export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const { timeoutMs = 30_000, signal: callerSignal, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new TimeoutError(timeoutMs, "fetch")), timeoutMs);
  // Honor the caller's signal too.
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener("abort", () => controller.abort(callerSignal.reason));
  }
  try {
    return await fetch(input, { ...rest, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
