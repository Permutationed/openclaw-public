/**
 * BUG_AUDIT #065 — OutboundTab must render without a Next router context.
 *
 * The file-level comment in OutboundTab.tsx promises the no-router test
 * seam (window.location.assign + __outboundTabNav) avoids `useRouter`.
 * Pre-fix the component still called `useRouter()` at the top, so a
 * render in a test without `mock.module("next/navigation", ...)` threw
 * the "invariant expected app router to be mounted" error.
 *
 * This test deliberately does NOT mock next/navigation. If a future edit
 * re-introduces `useRouter()` (or any other hook that requires a Next
 * provider) the render will throw and this test fails.
 */
import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { OutboundTab } from "./OutboundTab";

test("OutboundTab renders without a Next router provider (#065)", () => {
  // Quiet the campaigns fetch so the test doesn't dangle on a real network
  // call; we don't care about the response for this regression — only that
  // the component mounts without throwing.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ campaigns: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
  try {
    expect(() => render(<OutboundTab />)).not.toThrow();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
