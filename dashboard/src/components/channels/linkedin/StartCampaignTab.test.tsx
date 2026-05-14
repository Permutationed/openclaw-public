import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, waitFor, act, fireEvent, screen } from "@testing-library/react";
import { StartCampaignTab } from "./StartCampaignTab";

interface MockState {
  campaignsResolvers: Array<{
    resolve: () => void;
    aborted: () => boolean;
  }>;
}

function makeFetchMock(state: MockState): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const signal = init?.signal ?? null;
    if (url.includes("/api/linkedin/campaigns")) {
      let resolveFn!: () => void;
      const gate = new Promise<void>((res) => (resolveFn = res));
      state.campaignsResolvers.push({
        resolve: resolveFn,
        aborted: () => signal?.aborted ?? false,
      });
      if (signal) {
        if (signal.aborted) {
          return Promise.reject(
            Object.assign(new Error("Aborted"), { name: "AbortError" }),
          );
        }
        signal.addEventListener("abort", () => resolveFn());
      }
      return gate.then(() => {
        if (signal?.aborted) {
          return Promise.reject(
            Object.assign(new Error("Aborted"), { name: "AbortError" }),
          );
        }
        return new Response(
          JSON.stringify({ campaignsDir: "/x", campaigns: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  }) as typeof fetch;
}

const originalFetch = globalThis.fetch;
let state: MockState;

beforeEach(() => {
  state = { campaignsResolvers: [] };
  globalThis.fetch = makeFetchMock(state);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("L4: StartCampaignTab — unmount aborts in-flight campaign load", async () => {
  const { unmount } = render(<StartCampaignTab />);
  await waitFor(() => {
    expect(state.campaignsResolvers.length).toBeGreaterThanOrEqual(1);
  });

  let threw = false;
  try {
    await act(async () => {
      unmount();
      await new Promise((r) => setTimeout(r, 30));
    });
  } catch {
    threw = true;
  }
  expect(threw).toBe(false);
  // The mount-time campaign load should have been aborted.
  expect(state.campaignsResolvers[0].aborted()).toBe(true);
});

test("BUG_AUDIT #014: Refresh button routes through useAbortablePoll (aborts in-flight poll)", async () => {
  render(<StartCampaignTab />);

  // Wait for the initial mount-time campaigns poll to register.
  await waitFor(() => {
    expect(state.campaignsResolvers.length).toBeGreaterThanOrEqual(1);
  });
  const initialCallCount = state.campaignsResolvers.length;

  // The initial poll is still in-flight (we haven't resolved it). Its signal
  // must NOT yet be aborted.
  expect(state.campaignsResolvers[0].aborted()).toBe(false);

  // Click Refresh. If wired through useAbortablePoll.refresh(), this aborts
  // the previous controller before issuing the next fetch. If wired through
  // raw load(), the previous in-flight signal stays alive — that's the bug.
  const refreshBtn = await screen.findByRole("button", { name: /refresh/i });
  await act(async () => {
    fireEvent.click(refreshBtn);
    // Yield so the hook's refresh() can abort + issue the new fetch.
    await new Promise((r) => setTimeout(r, 10));
  });

  // The previous in-flight campaigns fetch must have been aborted by the
  // hook before its replacement was issued. (Regression guard for #014:
  // raw `load()` does NOT abort, so a slow manual refresh could resolve
  // AFTER a fresher poll and clobber state.)
  expect(state.campaignsResolvers[0].aborted()).toBe(true);
  // And a new fetch must have been issued.
  expect(state.campaignsResolvers.length).toBeGreaterThan(initialCallCount);
});
