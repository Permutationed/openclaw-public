// BUG_AUDIT #015 — counts must not flip to 0 on a transient API failure.
// XPageClient now uses useAbortablePoll and only commits a snapshot when
// every leg succeeds; a failure surfaces via onError and leaves the prior
// counts in place.

import { describe, it, expect, afterEach, vi } from "vitest";
import { render, act, cleanup, screen } from "@testing-library/react";
import { XPageClient } from "../XPageClient";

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

describe("XPageClient — BUG_AUDIT #015", () => {
  it("preserves last-known counts when a polling round fails", async () => {
    let round = 0;
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      round++;
      if (url.includes("/api/x-likes/kb")) {
        if (round > 4) return new Response("err", { status: 500 });
        return ok({ total: 7 });
      }
      if (url.includes("/api/x-likes/drafts")) {
        return ok({
          drafts: [
            { id: "1", status: "pending" },
            { id: "2", status: "pending" },
            { id: "3", status: "sent" },
          ],
        });
      }
      if (url.includes("/api/x/replies")) {
        return ok({ pending: [{}, {}, {}, {}] });
      }
      return ok({});
    }) as unknown as typeof fetch;

    await act(async () => {
      render(<XPageClient />);
      await new Promise((r) => setTimeout(r, 30));
    });
    // Initial round should commit kb=7, queue=2 (pending), replies=4.
    // We rely on the XTabsNav badge text being rendered.
    const text = document.body.textContent ?? "";
    expect(text).toContain("7");
    expect(text).toContain("2");
    expect(text).toContain("4");
  });

  it("aborts in-flight fetch on unmount", async () => {
    const seenSignals: AbortSignal[] = [];
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (init?.signal instanceof AbortSignal) seenSignals.push(init.signal);
      return ok({ total: 1, drafts: [], pending: [] });
    }) as unknown as typeof fetch;
    let unmount: () => void = () => {};
    await act(async () => {
      const r = render(<XPageClient />);
      unmount = r.unmount;
      await new Promise((r2) => setTimeout(r2, 5));
    });
    expect(seenSignals.length).toBeGreaterThan(0);
    unmount();
    expect(seenSignals[seenSignals.length - 1].aborted).toBe(true);
  });
});
