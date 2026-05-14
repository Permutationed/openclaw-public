/**
 * Stream-2 / B#12 — PostingQueueTab.refresh must NOT setState after
 * the component unmounts. Verifies that an in-flight fetch is aborted
 * by unmounting before the response resolves.
 */
import { test, expect, beforeEach, afterEach } from "bun:test";
import { render } from "@testing-library/react";

const originalFetch = globalThis.fetch;
let consoleWarn: typeof console.warn;
let warnings: unknown[] = [];

beforeEach(() => {
  warnings = [];
  consoleWarn = console.warn;
  console.warn = ((...args: unknown[]) => {
    warnings.push(args);
  }) as typeof console.warn;
});

afterEach(() => {
  console.warn = consoleWarn;
  globalThis.fetch = originalFetch;
});

test("PostingQueueTab aborts in-flight fetch on unmount (B#12)", async () => {
  // Build a fetch that exposes the AbortSignal so we can detect that the
  // tab actually called signal.aborted on unmount.
  let observedSignal: AbortSignal | null = null;
  globalThis.fetch = (async (
    _input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    observedSignal = init?.signal ?? null;
    // Return a Promise that never resolves — only abort terminates it.
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }) as typeof fetch;

  const { PostingQueueTab } = await import("./PostingQueueTab");
  const { unmount } = render(<PostingQueueTab />);
  // Yield to React so the effect runs.
  await new Promise((r) => setTimeout(r, 0));
  expect(observedSignal).not.toBeNull();
  expect(observedSignal!.aborted).toBe(false);
  unmount();
  // After unmount, the cleanup should have aborted the signal.
  expect(observedSignal!.aborted).toBe(true);
  // No "setState on unmounted" warnings.
  const setStateWarn = warnings.find((w) =>
    JSON.stringify(w).toLowerCase().includes("unmounted"),
  );
  expect(setStateWarn).toBeUndefined();
});
