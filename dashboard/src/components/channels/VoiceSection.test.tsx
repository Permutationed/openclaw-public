import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor, act } from "@testing-library/react";
import { VoiceSection } from "./VoiceSection";

interface FetchCall {
  url: string;
  signal?: AbortSignal | null;
}

interface MockState {
  // Per-search resolver — the test controls when to deliver each response so
  // we can deterministically order stale vs. fresh.
  pendingKbResolvers: Array<{
    search: string;
    resolve: () => void;
    aborted: () => boolean;
  }>;
}

function makeFetchMock(state: MockState, calls: FetchCall[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const signal = init?.signal ?? null;
    calls.push({ url, signal });
    if (url.includes("/api/x-likes/drafts")) {
      return new Response(JSON.stringify({ ok: true, drafts: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/api/x-likes/settings")) {
      return new Response(
        JSON.stringify({ ok: true, settings: { enabled: true } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }
    if (url.includes("/api/x-likes/kb")) {
      const u = new URL(url, "http://localhost");
      const search = u.searchParams.get("search") ?? "";
      // Block until test resolves explicitly.
      let resolveFn!: () => void;
      const gate = new Promise<void>((res) => (resolveFn = res));
      state.pendingKbResolvers.push({
        search,
        resolve: resolveFn,
        aborted: () => signal?.aborted ?? false,
      });
      // Listen for abort so we can reject with AbortError.
      if (signal) {
        if (signal.aborted) {
          return Promise.reject(
            Object.assign(new Error("Aborted"), { name: "AbortError" }),
          );
        }
        signal.addEventListener("abort", () => resolveFn());
      }
      await gate;
      if (signal?.aborted) {
        return Promise.reject(
          Object.assign(new Error("Aborted"), { name: "AbortError" }),
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          entries: [
            {
              id: `entry-${search || "all"}`,
              text: `corpus entry for search='${search}'`,
              authorHandle: "alice",
              status: "included",
              source: "manual",
            },
          ],
          total: 1,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const originalFetch = globalThis.fetch;
let state: MockState;
let calls: FetchCall[];

beforeEach(() => {
  state = { pendingKbResolvers: [] };
  calls = [];
  const fn = makeFetchMock(state, calls);
  globalThis.fetch = fn;
  // VoiceSection.refresh uses `new URL("/api/x-likes/kb", window.location.origin)`
  // — happy-dom's default window.location.origin is "null" which throws
  // "Invalid URL". Navigate to a real origin before each test.
  if (typeof window !== "undefined") {
    try {
      (window as unknown as { happyDOM?: { setURL?: (s: string) => void } })
        .happyDOM?.setURL?.("http://localhost/");
    } catch {
      /* fallthrough — best effort */
    }
  }
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("M10: VoiceSection aborts the prior corpus fetch when search changes", async () => {
  let container!: HTMLElement;
  await act(async () => {
    container = render(<VoiceSection />).container;
  });

  // First refresh fires on mount with empty search.
  await waitFor(() => {
    expect(state.pendingKbResolvers.length).toBeGreaterThanOrEqual(1);
  });

  // Update the search input to trigger a new refresh; the prior fetch
  // should be aborted.
  const search = container.querySelector(
    'input[placeholder="search corpus…"]',
  ) as HTMLInputElement;
  expect(search).toBeTruthy();
  await act(async () => {
    fireEvent.change(search, { target: { value: "biotech" } });
  });

  // Wait for the second refresh to register.
  await waitFor(() => {
    expect(state.pendingKbResolvers.length).toBeGreaterThanOrEqual(2);
  });

  // Two distinct kb requests should have gone out, each with its own
  // signal — the first one's signal should be aborted (the controller it
  // belonged to was aborted by the M10 fix).
  const kbCalls = calls.filter((c) => c.url.includes("/api/x-likes/kb"));
  expect(kbCalls.length).toBeGreaterThanOrEqual(2);
  expect(kbCalls[0].signal).toBeTruthy();
  // happy-dom's AbortSignal inheritance is sometimes strange; query the
  // pendingKbResolvers' captured `aborted()` predicate which returns
  // signal?.aborted — tested above to work — to avoid happy-dom property
  // descriptor quirks on the stored signal reference.
  const firstResolver = state.pendingKbResolvers[0];
  expect(firstResolver.aborted()).toBe(true);
});

test("M10: VoiceSection — stale corpus response does not overwrite the newer one", async () => {
  const { container } = render(<VoiceSection />);

  await waitFor(() => {
    expect(state.pendingKbResolvers.length).toBeGreaterThanOrEqual(1);
  });
  // Type a search so we have a clear "newer" request to identify.
  const search = container.querySelector(
    'input[placeholder="search corpus…"]',
  ) as HTMLInputElement;
  await act(async () => {
    fireEvent.change(search, { target: { value: "fresh-query" } });
  });
  await waitFor(() => {
    expect(state.pendingKbResolvers.length).toBeGreaterThanOrEqual(2);
  });

  // Find the request keyed by search string (more robust than index since
  // mount triggers an empty-search request and a typed request).
  const firstReq = state.pendingKbResolvers.find((r) => r.search === "")!;
  const secondReq = state.pendingKbResolvers.find(
    (r) => r.search === "fresh-query",
  )!;
  expect(firstReq).toBeTruthy();
  expect(secondReq).toBeTruthy();

  // Resolve the fresh (second) request first.
  await act(async () => {
    secondReq.resolve();
    await new Promise((r) => setTimeout(r, 50));
  });
  // The fresh corpus entry should now be visible.
  await waitFor(() => {
    expect(container.textContent ?? "").toContain("fresh-query");
  });

  // Now resolve the stale first request. Even though its response would
  // show the empty-search corpus, the abort guard should prevent
  // setKb from overwriting the fresh state.
  await act(async () => {
    firstReq.resolve();
    await new Promise((r) => setTimeout(r, 60));
  });
  // Newer corpus content still visible.
  expect(container.textContent ?? "").toContain("fresh-query");
});
