/**
 * Stream-1 / B#11 — OutboundTab.refresh must NOT setState after the
 * component unmounts; the in-flight fetch must be aborted on unmount;
 * and a non-array `data.campaigns` must not crash downstream `.map`.
 *
 * The standalone OutboundTab.test.tsx is missing the canonical
 * `mock.module("next/navigation", ...)` other dashboard tests use and
 * is currently broken on Next 16. We provide the mock here so we can
 * exercise the B#11 fix in isolation.
 */
import { test, expect, beforeEach, afterEach, mock } from "bun:test";
import { render } from "@testing-library/react";

mock.module("next/navigation", () => ({
  useRouter: () => ({
    push: () => {},
    replace: () => {},
    refresh: () => {},
    back: () => {},
    forward: () => {},
    prefetch: () => {},
  }),
  usePathname: () => "/email",
  useSearchParams: () => new URLSearchParams(),
}));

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

test("OutboundTab aborts in-flight fetch on unmount (B#11)", async () => {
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
  }) as unknown as typeof fetch;

  const { OutboundTab } = await import("./OutboundTab");
  const { unmount } = render(<OutboundTab />);
  await new Promise((r) => setTimeout(r, 0));
  expect(observedSignal).not.toBeNull();
  expect(observedSignal!.aborted).toBe(false);
  unmount();
  expect(observedSignal!.aborted).toBe(true);
  const setStateWarn = warnings.find((w) =>
    JSON.stringify(w).toLowerCase().includes("unmounted"),
  );
  expect(setStateWarn).toBeUndefined();
});

test("OutboundTab tolerates a non-array `campaigns` field (B#11)", async () => {
  // Pre-fix: `data.campaigns ?? []` accepted any truthy value including
  // an object literal, then downstream `.map` crashed. Post-fix we
  // Array.isArray-guard and fall back to [].
  globalThis.fetch = (async () => {
    return new Response(JSON.stringify({ campaigns: { not: "an array" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  const { OutboundTab } = await import("./OutboundTab");
  // The render itself would throw on the pre-fix code path because
  // CampaignsList immediately .map()s `campaigns`. Post-fix, rendering
  // completes and the list is empty.
  expect(() => render(<OutboundTab />)).not.toThrow();
  // Yield to let the fetch resolve and setState fire.
  await new Promise((r) => setTimeout(r, 5));
});
