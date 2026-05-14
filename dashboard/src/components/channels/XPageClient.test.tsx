import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor, act } from "@testing-library/react";
import { XPageClient } from "./XPageClient";

interface FetchCall {
  url: string;
  init?: RequestInit;
}

interface MockState {
  kbTotal: number;
  drafts: Array<{ id: string; status: string; text: string; createdAt: string }>;
  pending: Array<unknown>;
}

function makeFetchMock(state: MockState): {
  fn: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    if (url.startsWith("/api/x-likes/kb")) {
      return new Response(
        JSON.stringify({ ok: true, entries: [], total: state.kbTotal }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.startsWith("/api/x-likes/drafts") && (!init || init.method !== "POST")) {
      return new Response(
        JSON.stringify({ ok: true, drafts: state.drafts }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "/api/x/replies" && (!init || init.method !== "POST")) {
      return new Response(
        JSON.stringify({
          ok: true,
          pending: state.pending,
          awaiting: state.pending.length,
          sentToday: 0,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fn, calls };
}

const originalFetch = globalThis.fetch;
let state: MockState;
let fetchState: ReturnType<typeof makeFetchMock>;

beforeEach(() => {
  state = { kbTotal: 0, drafts: [], pending: [] };
  fetchState = makeFetchMock(state);
  globalThis.fetch = fetchState.fn;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("XPageClient renders three tabs", async () => {
  const { container } = render(<XPageClient />);
  await waitFor(() => {
    const tabs = container.querySelectorAll('[role="tab"]');
    expect(tabs.length).toBe(3);
  });
});

test("XPageClient defaults to the queue tab", async () => {
  const { container } = render(<XPageClient />);
  await waitFor(() => {
    const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
    const selected = tabs.filter((t) => t.getAttribute("aria-selected") === "true");
    expect(selected.length).toBe(1);
    expect(selected[0].textContent).toContain("Posting Queue");
  });
  // Queue tab content visible
  await waitFor(() => {
    expect(container.textContent).toContain("Generate draft");
  });
});

test("XPageClient switches to KB tab when clicked", async () => {
  const { container } = render(<XPageClient />);
  await waitFor(() => {
    expect(container.textContent).toContain("Generate draft");
  });
  const tabs = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
  const kbTab = tabs.find((t) => t.textContent?.includes("Knowledge Base"));
  expect(kbTab).toBeTruthy();
  fireEvent.click(kbTab!);
  await waitFor(() => {
    // KbTab unique copy: "Refresh all" button label
    expect(container.textContent).toContain("Refresh all");
  });
  // Queue-only string no longer rendered
  expect(container.textContent).not.toContain("Generate draft");
});

test("XPageClient switches to Replies tab when clicked", async () => {
  const { container } = render(<XPageClient />);
  await waitFor(() => {
    expect(container.textContent).toContain("Generate draft");
  });
  const tabs = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
  const replies = tabs.find((t) => t.textContent?.includes("Replies"));
  expect(replies).toBeTruthy();
  fireEvent.click(replies!);
  await waitFor(() => {
    // RepliesTab unique copy: "Mute keyword" button
    expect(container.textContent).toContain("Mute keyword");
  });
  expect(container.textContent).not.toContain("Generate draft");
});

test("XPageClient updates badge counts after fetch tick", async () => {
  state.kbTotal = 12;
  state.drafts = [
    { id: "p1", status: "pending", text: "x", createdAt: "2026-05-04T00:00:00.000Z" },
    { id: "p2", status: "pending", text: "y", createdAt: "2026-05-04T00:00:00.000Z" },
    { id: "s1", status: "sent", text: "z", createdAt: "2026-05-04T00:00:00.000Z" },
  ];
  state.pending = [{ id: "r1" }, { id: "r2" }, { id: "r3" }];

  const { container } = render(<XPageClient />);

  await waitFor(() => {
    const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
    expect(tabs[0].textContent).toContain("12");
    // Only the 2 pending drafts count toward queue, not the sent one.
    expect(tabs[1].textContent).toContain("2");
    expect(tabs[2].textContent).toContain("3");
  });
});

test("XPageClient swallows fetch errors and renders zero counts", async () => {
  globalThis.fetch = (async () => {
    throw new Error("network down");
  }) as unknown as typeof fetch;
  const { container } = render(<XPageClient />);
  await waitFor(() => {
    const tabs = container.querySelectorAll('[role="tab"]');
    expect(tabs.length).toBe(3);
  });
  // Should still render without throwing; counts stay at 0.
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  expect(tabs[0].textContent).toContain("0");
  expect(tabs[1].textContent).toContain("0");
  expect(tabs[2].textContent).toContain("0");
});

// B#10: in-flight polling fetch must be aborted on unmount so a slow
// poll can't commit state after the component is gone. We override
// fetch BEFORE rendering so that the effect's first tick sees our
// instrumented stub.
test("XPageClient aborts in-flight fetches on unmount (B#10)", async () => {
  const observed: AbortSignal[] = [];
  // Synchronously record the signal at the moment fetch is called, then
  // return a promise that only settles on abort.
  const stubFetch = ((
    _input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    if (init?.signal) observed.push(init.signal);
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }) as unknown as typeof fetch;
  // Replace AFTER the beforeEach `globalThis.fetch = fetchState.fn`
  // has already run. Done before render so the first effect tick sees
  // our stub.
  globalThis.fetch = stubFetch;
  const { unmount } = render(<XPageClient />);
  // Allow several microtask flushes so all three Promise.all branches
  // call fetch.
  await new Promise((r) => setTimeout(r, 20));
  expect(observed.length).toBeGreaterThan(0);
  expect(observed.every((s) => !s.aborted)).toBe(true);
  unmount();
  expect(observed.every((s) => s.aborted)).toBe(true);
});
