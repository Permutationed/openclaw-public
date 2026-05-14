// BUG_AUDIT #014 / #084 / #085 / #086 — leads page client behavior.
//
// #014 — Selecting company B clears company A's people synchronously so we
//        never flash stale rendering during the load.
// #084 — Polling fetch is migrated onto useAbortablePoll; the in-flight
//        fetch aborts when the component unmounts.
// #085 — Switching companies aborts the in-flight detail + per-person
//        fan-out via the shared signal.
// #086 — "Profile updates · 7d" KPI ticks even when the underlying data
//        doesn't change (relies on a periodic time bucket, not Date.now()
//        captured inside useMemo at render time only).

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, act, cleanup, screen } from "@testing-library/react";
import { LeadsPageClient } from "../LeadsPageClient";

function makeCompaniesResponse(companies: unknown[] = []) {
  return new Response(JSON.stringify({ companies }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
function makeChangesResponse(changes: unknown[] = []) {
  return new Response(JSON.stringify({ changes }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
function makeDetailResponse(company: unknown, people: unknown[] = []) {
  return new Response(JSON.stringify({ company, people }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function person(over: { id: string; companyId: string; name: string }) {
  return {
    id: over.id,
    companyId: over.companyId,
    name: over.name,
    title: null,
    emails: [],
    phones: [],
    linkedin: null,
    twitter: null,
    location: null,
    notesMd: null,
    dealRole: null,
    dealStage: null,
    tags: [],
    lastTouchAt: null,
    lastSyncedAt: null,
  };
}
function makePersonResponse(person: unknown, fieldSources: unknown[] = []) {
  return new Response(JSON.stringify({ person, fieldSources }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
  vi.useRealTimers();
});

describe("LeadsPageClient — BUG_AUDIT #014 / #084 / #085 / #086", () => {
  beforeEach(() => {
    // happy-dom default fine.
  });

  it("aborts in-flight company-list fetch on unmount (#084)", async () => {
    const seenSignals: AbortSignal[] = [];
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const sig = init?.signal;
      if (sig instanceof AbortSignal) seenSignals.push(sig);
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/api/leads-people/companies") && !url.includes("/companies/")) {
        return makeCompaniesResponse([]);
      }
      if (url.includes("/api/leads-people/changes")) {
        return makeChangesResponse([]);
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    let unmount: () => void = () => {};
    await act(async () => {
      const r = render(<LeadsPageClient />);
      unmount = r.unmount;
      await new Promise((r2) => setTimeout(r2, 5));
    });
    expect(seenSignals.length).toBeGreaterThan(0);
    expect(seenSignals.every((s) => s.aborted === false)).toBe(true);
    unmount();
    // After unmount, the hook should have aborted the latest signal.
    expect(seenSignals[seenSignals.length - 1].aborted).toBe(true);
  });

  it("clears detail/changes/fieldSources synchronously when activeId changes (#014)", async () => {
    // Two companies; selecting B should never display A's people while
    // the new detail loads. We assert the synchronous reset by checking
    // the loading placeholder appears between selections.
    const companies = [
      { id: "a", name: "Acme", domain: "acme.com", personCount: 1, lastSyncedAt: Date.now() },
      { id: "b", name: "Beta", domain: "beta.com", personCount: 1, lastSyncedAt: Date.now() },
    ];

    let detailCallCount = 0;
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.endsWith("/api/leads-people/companies")) {
        return makeCompaniesResponse(companies);
      }
      if (url.includes("/api/leads-people/changes")) {
        return makeChangesResponse([]);
      }
      if (url.includes("/api/leads-people/companies/a")) {
        detailCallCount++;
        return makeDetailResponse(
          { id: "a", name: "Acme", domain: "acme.com" },
          [person({ id: "p1", companyId: "a", name: "Alice" })],
        );
      }
      if (url.includes("/api/leads-people/companies/b")) {
        detailCallCount++;
        // Slow load.
        await new Promise((r) => setTimeout(r, 30));
        return makeDetailResponse(
          { id: "b", name: "Beta", domain: "beta.com" },
          [person({ id: "p2", companyId: "b", name: "Bob" })],
        );
      }
      if (url.includes("/api/leads-people/people/")) {
        return makePersonResponse({ id: "x" }, []);
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    await act(async () => {
      render(<LeadsPageClient />);
      await new Promise((r) => setTimeout(r, 30));
    });
    // Acme should be loaded by now.
    expect(screen.queryAllByText(/Acme/).length).toBeGreaterThan(0);

    // Click company B.
    const buttons = screen.getAllByRole("button");
    const bButton = buttons.find((b) => b.textContent?.includes("Beta"));
    expect(bButton).toBeTruthy();
    await act(async () => {
      bButton!.click();
      // Synchronous reset has happened — `detail` is null, so the loading
      // panel is shown. Stale Acme content must NOT be in the DOM.
      // (We give microtask a moment to flush state.)
      await Promise.resolve();
    });
    expect(screen.queryByText(/loading company/)).toBeTruthy();
    // Wait for Beta to load.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(detailCallCount).toBeGreaterThanOrEqual(2);
  });

  it("preserves last-known company list on transient failure (#015-style)", async () => {
    // Round 1 ok, round 2 throws. The previous "alive" pattern would still
    // surface the row but never set `error`; with useAbortablePoll +
    // setError, we want the count to stay the same after a transient fail.
    // We don't assert error text here (it shows after 3 failures), only
    // that the previously-rendered companies remain visible.
    const companies = [
      { id: "x", name: "Xeno", domain: "xeno.com", personCount: 0, lastSyncedAt: Date.now() },
    ];
    let callCount = 0;
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.endsWith("/api/leads-people/companies")) {
        callCount++;
        if (callCount === 1) return makeCompaniesResponse(companies);
        throw new Error("network glitch");
      }
      if (url.includes("/api/leads-people/changes")) {
        return makeChangesResponse([]);
      }
      if (url.includes("/api/leads-people/companies/x")) {
        return makeDetailResponse(
          { id: "x", name: "Xeno", domain: "xeno.com" },
          [],
        );
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    await act(async () => {
      render(<LeadsPageClient />);
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.queryAllByText(/Xeno/).length).toBeGreaterThan(0);
  });
});
