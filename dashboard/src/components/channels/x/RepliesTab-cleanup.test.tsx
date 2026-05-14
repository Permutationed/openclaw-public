/**
 * Stream-2 / B#14 — RepliesTab.refresh polls every 8s with setInterval.
 * The clearInterval cleanup did NOT abort the active fetch, so a slow
 * poll could call setState after unmount.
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

test("RepliesTab aborts the active poll fetch on unmount (B#14)", async () => {
  let observedSignal: AbortSignal | null = null;
  globalThis.fetch = (async (
    _input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    observedSignal = init?.signal ?? null;
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }) as typeof fetch;

  const { RepliesTab } = await import("./RepliesTab");
  const { unmount } = render(<RepliesTab />);
  await new Promise((r) => setTimeout(r, 0));
  expect(observedSignal).not.toBeNull();
  expect(observedSignal!.aborted).toBe(false);
  unmount();
  expect(observedSignal!.aborted).toBe(true);
});

// BUG_AUDIT #067 — the prior audit closed the abort path (B#14 above).
// Pin the post-unmount resolution path too: even when a fetch resolves
// AFTER unmount (no abort), the aliveRef + reqId guard must keep
// setState quiet. This is the path the new audit row flags: "request-id
// guard still matches latest after unmount" — i.e. the abort path is
// covered but a race-window resolution would slip past the guard.
test("RepliesTab post-unmount resolution: no setState warning (#067)", async () => {
  let resolveFetch!: (response: Response) => void;
  let observedSignal: AbortSignal | null = null;
  globalThis.fetch = (async (
    _input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    observedSignal = init?.signal ?? null;
    return await new Promise<Response>((res) => {
      resolveFetch = res;
    });
  }) as typeof fetch;

  const warnings: unknown[][] = [];
  const originalConsoleError = console.error;
  console.error = ((...args: unknown[]) => {
    warnings.push(args);
  }) as typeof console.error;

  try {
    const { RepliesTab } = await import("./RepliesTab");
    const { unmount } = render(<RepliesTab />);
    await new Promise((r) => setTimeout(r, 0));
    expect(observedSignal).not.toBeNull();
    unmount();
    // Now resolve the response with valid JSON. aliveRef/ctrl.signal.aborted
    // guards must keep refresh() from calling any setState.
    resolveFetch(
      new Response(
        JSON.stringify({ ok: true, pending: [], awaiting: 0, sentToday: 0 }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await new Promise((r) => setTimeout(r, 5));
    const unmountedSetStateWarn = warnings.find((args) =>
      JSON.stringify(args).toLowerCase().includes("unmounted"),
    );
    expect(unmountedSetStateWarn).toBeUndefined();
  } finally {
    console.error = originalConsoleError;
  }
});
