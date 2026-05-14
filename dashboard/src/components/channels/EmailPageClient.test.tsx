import { test, expect, beforeEach, afterEach, afterAll, mock } from "bun:test";
import { render, fireEvent, waitFor } from "@testing-library/react";

// Stub out the heavy child orchestrator components so this test focuses on
// the EmailPageClient shell behavior (tab switching + count fetches).
// Each child renders a unique data-testid so we can assert which tab is
// currently mounted.
mock.module("./email/ImportantInboxTab", () => ({
  ImportantInboxTab: () => <div data-testid="important-inbox-tab">inbox-tab</div>,
}));
mock.module("./email/OutboundTab", () => ({
  OutboundTab: () => <div data-testid="outbound-tab">outbound-tab</div>,
}));

// Cross-file isolation: bun's `mock.module()` is process-wide and persists
// across test files. Restore the real modules after this file's tests so
// downstream tests (e.g. ImportantInboxTab.test.tsx, OutboundTab.test.tsx)
// see the real implementations rather than these stubs.
afterAll(async () => {
  const cb = `?bypass=${Math.random()}`;
  const realInbox = await import(`./email/ImportantInboxTab${cb}`);
  const realOutbound = await import(`./email/OutboundTab${cb}`);
  mock.module("./email/ImportantInboxTab", () =>
    Object.fromEntries(
      Object.keys(realInbox).map((k) => [
        k,
        (realInbox as Record<string, unknown>)[k],
      ]),
    ),
  );
  mock.module("./email/OutboundTab", () =>
    Object.fromEntries(
      Object.keys(realOutbound).map((k) => [
        k,
        (realOutbound as Record<string, unknown>)[k],
      ]),
    ),
  );
  mock.restore();
});

import { EmailPageClient } from "./EmailPageClient";

interface FetchCall {
  url: string;
  init?: RequestInit;
}

interface MockState {
  todoStatus: number;
  todoActions: Array<{ id: string }>;
  campaignsStatus: number;
  campaigns: Array<{ status: string }>;
}

function makeFetchMock(state: MockState): {
  fn: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    if (url === "/api/email/todo") {
      return new Response(
        JSON.stringify({ actions: state.todoActions }),
        {
          status: state.todoStatus,
          headers: { "content-type": "application/json" },
        },
      );
    }
    if (url === "/api/email/campaigns") {
      return new Response(
        JSON.stringify({ campaigns: state.campaigns }),
        {
          status: state.campaignsStatus,
          headers: { "content-type": "application/json" },
        },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fn, calls };
}

const originalFetch = globalThis.fetch;
const originalSetInterval = globalThis.setInterval;
const originalSetTimeout = globalThis.setTimeout;
let state: MockState;
let fetchState: ReturnType<typeof makeFetchMock>;
let intervalCalls: Array<{ delay: number }>;

beforeEach(() => {
  state = {
    todoStatus: 200,
    todoActions: [],
    campaignsStatus: 200,
    campaigns: [],
  };
  fetchState = makeFetchMock(state);
  globalThis.fetch = fetchState.fn;
  intervalCalls = [];
  globalThis.setInterval = ((_fn: () => void, delay: number) => {
    intervalCalls.push({ delay });
    // Return a sentinel handle we never fire; clearInterval is a no-op for it.
    return 0 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  // Plan D Task 2 (#059) migrated useAbortablePoll from setInterval to a
  // self-rescheduling setTimeout chain. Capture the 60s scheduled tick
  // via setTimeout for the EmailPageClient refresh-interval test below.
  globalThis.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (typeof delay === "number") {
      intervalCalls.push({ delay });
    }
    return originalSetTimeout(fn as () => void, delay ?? 0, ...args);
  }) as unknown as typeof setTimeout;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.setInterval = originalSetInterval;
  globalThis.setTimeout = originalSetTimeout;
});

test("EmailPageClient renders both tabs in the tablist", async () => {
  const { container } = render(<EmailPageClient />);
  await waitFor(() => {
    const tabs = container.querySelectorAll('[role="tab"]');
    expect(tabs.length).toBe(2);
  });
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  expect(tabs[0].textContent).toContain("Important Inbox");
  expect(tabs[1].textContent).toContain("Outbound");
});

test("EmailPageClient defaults to the inbox tab", async () => {
  const { container, getByTestId } = render(<EmailPageClient />);
  await waitFor(() => {
    expect(getByTestId("important-inbox-tab")).toBeTruthy();
  });
  expect(container.querySelector('[data-testid="outbound-tab"]')).toBeNull();
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  const selected = tabs.filter((t) => t.getAttribute("aria-selected") === "true");
  expect(selected.length).toBe(1);
  expect(selected[0]?.textContent).toContain("Important Inbox");
});

test("EmailPageClient switches to outbound tab when clicked", async () => {
  const { container, getByTestId } = render(<EmailPageClient />);
  await waitFor(() => {
    expect(getByTestId("important-inbox-tab")).toBeTruthy();
  });
  const tabs = Array.from(
    container.querySelectorAll('[role="tab"]'),
  ) as HTMLButtonElement[];
  const outboundTab = tabs.find((t) =>
    t.textContent?.includes("Outbound"),
  ) as HTMLButtonElement;
  expect(outboundTab).toBeTruthy();
  fireEvent.click(outboundTab);
  await waitFor(() => {
    expect(getByTestId("outbound-tab")).toBeTruthy();
  });
  expect(container.querySelector('[data-testid="important-inbox-tab"]')).toBeNull();
});

test("EmailPageClient populates tab counts from /api/email/todo and /api/email/campaigns", async () => {
  state.todoActions = [{ id: "a" }, { id: "b" }, { id: "c" }];
  state.campaigns = [
    { status: "active" },
    { status: "scheduled" },
    { status: "paused" },
    { status: "ended" },
  ];
  const { container } = render(<EmailPageClient />);
  await waitFor(() => {
    const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
    // inbox tab shows todoActions length
    expect(tabs[0]?.textContent).toContain("3");
    // outbound tab shows count of active|scheduled (2 of 4)
    expect(tabs[1]?.textContent).toContain("2");
  });
  const todoCalls = fetchState.calls.filter((c) => c.url === "/api/email/todo");
  const campCalls = fetchState.calls.filter(
    (c) => c.url === "/api/email/campaigns",
  );
  expect(todoCalls.length).toBeGreaterThanOrEqual(1);
  expect(campCalls.length).toBeGreaterThanOrEqual(1);
});

test("EmailPageClient swallows fetch errors and renders zero counts", async () => {
  globalThis.fetch = (async () => {
    throw new Error("network down");
  }) as unknown as typeof fetch;
  const { container } = render(<EmailPageClient />);
  await waitFor(() => {
    const tabs = container.querySelectorAll('[role="tab"]');
    expect(tabs.length).toBe(2);
  });
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  expect(tabs[0]?.textContent).toContain("0");
  expect(tabs[1]?.textContent).toContain("0");
});

test("EmailPageClient sets up a 60s refresh interval", async () => {
  const { container } = render(<EmailPageClient />);
  await waitFor(() => {
    expect(container.querySelectorAll('[role="tab"]').length).toBe(2);
  });
  // At least one setInterval invocation should be the 60s count refresh.
  const sixtySecond = intervalCalls.find((c) => c.delay === 60_000);
  expect(sixtySecond).toBeTruthy();
});
