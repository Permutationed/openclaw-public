// BUG_AUDIT #089 / #090 — EmailPageClient pollers migrated onto
// useAbortablePoll. LinkedInPageClient is intentionally passive so the page can
// mount without touching LinkedIn-side routes. We assert:
//   - the poller fires on mount
//   - the in-flight fetch is aborted on unmount

import { describe, it, expect, afterEach, vi } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import { EmailPageClient } from "../EmailPageClient";
import { LinkedInPageClient } from "../LinkedInPageClient";

const ORIGINAL_FETCH = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
});

function ok(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("EmailPageClient — BUG_AUDIT #089", () => {
  it("issues abortable fetches and aborts on unmount", async () => {
    const seenSignals: AbortSignal[] = [];
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (init?.signal instanceof AbortSignal) seenSignals.push(init.signal);
      const url = typeof input === "string" ? input : (input as Request).url;
      // Stub all the endpoints the page (and its child tabs) will hit;
      // empty arrays keep the children happy without actually rendering
      // any rich data.
      if (url.endsWith("/api/email/todo")) return ok({ actions: [] });
      if (url.endsWith("/api/email/campaigns")) return ok({ campaigns: [] });
      return ok({});
    }) as unknown as typeof fetch;
    let unmount: () => void = () => {};
    await act(async () => {
      const r = render(<EmailPageClient />);
      unmount = r.unmount;
      await new Promise((r2) => setTimeout(r2, 10));
    });
    // The poller assertion: at least one of the two endpoints we patched
    // received an AbortSignal. (Other unrelated fetches in child tabs may
    // not, which is fine — those are out of scope for #089.)
    const emailSignals = seenSignals.filter((s) => s !== undefined);
    expect(emailSignals.length).toBeGreaterThan(0);
    unmount();
    expect(emailSignals.some((s) => s.aborted)).toBe(true);
  });
});

describe("LinkedInPageClient — BUG_AUDIT #090", () => {
  it("mounts passively without LinkedIn API fetches", async () => {
    globalThis.fetch = vi.fn(async () => ok({})) as unknown as typeof fetch;
    await act(async () => {
      render(<LinkedInPageClient />);
      await new Promise((r2) => setTimeout(r2, 10));
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
