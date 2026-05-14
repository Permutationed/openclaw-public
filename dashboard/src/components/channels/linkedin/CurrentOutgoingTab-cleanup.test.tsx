/**
 * Stream-4 / B#16 — CurrentOutgoingTab.reload must abort the prior
 * in-flight fetch when a newer reload starts, and must NOT commit
 * setState after unmount.
 */
import { test, expect, beforeEach, afterEach } from "bun:test";
import { render } from "@testing-library/react";

const originalFetch = globalThis.fetch;

beforeEach(() => {
  /* noop */
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("CurrentOutgoingTab aborts in-flight fetch on unmount (B#16)", async () => {
  let observed: AbortSignal | null = null;
  globalThis.fetch = (async (
    _input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    observed = init?.signal ?? null;
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }) as typeof fetch;

  const { CurrentOutgoingTab } = await import("./CurrentOutgoingTab");
  const { unmount } = render(<CurrentOutgoingTab />);
  await new Promise((r) => setTimeout(r, 0));
  expect(observed).not.toBeNull();
  expect(observed!.aborted).toBe(false);
  unmount();
  expect(observed!.aborted).toBe(true);
});
