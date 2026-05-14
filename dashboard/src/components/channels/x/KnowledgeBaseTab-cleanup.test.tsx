/**
 * Stream-2 / B#13 — KnowledgeBaseTab.refresh must NOT setState after
 * unmount. The previous reqId-only guard only advanced on the NEXT
 * refresh, so the FINAL in-flight request could still commit.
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

test("KnowledgeBaseTab aborts in-flight fetches on unmount (B#13)", async () => {
  const observedSignals: AbortSignal[] = [];
  globalThis.fetch = (async (
    _input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    if (init?.signal) observedSignals.push(init.signal);
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }) as typeof fetch;

  const { KnowledgeBaseTab } = await import("./KnowledgeBaseTab");
  const { unmount } = render(<KnowledgeBaseTab />);
  await new Promise((r) => setTimeout(r, 0));
  expect(observedSignals.length).toBeGreaterThanOrEqual(2); // included + excluded
  expect(observedSignals.every((s) => !s.aborted)).toBe(true);
  unmount();
  expect(observedSignals.every((s) => s.aborted)).toBe(true);
  const setStateWarn = warnings.find((w) =>
    JSON.stringify(w).toLowerCase().includes("unmounted"),
  );
  expect(setStateWarn).toBeUndefined();
});
