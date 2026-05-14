import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { RepliesTab } from "./RepliesTab";
import type { ReplySuggestion } from "@/lib/x/replies";

const pendingSuggestion: ReplySuggestion = {
  id: "rep_1",
  mentionId: "mention_1",
  mentionTweetId: "tweet_1",
  authorHandle: "alice",
  authorName: "Alice",
  originalText: "what's brutalism?",
  originalUrl: "https://x.com/alice/status/1",
  suggestedReply: "raw materials, no decoration",
  confidence: 0.8,
  usedKbIds: ["kb-1"],
  status: "pending",
  createdAt: "2026-05-04T12:00:00.000Z",
};

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function makeFetchMock(opts?: {
  pending?: ReplySuggestion[];
  awaiting?: number;
  sentToday?: number;
}): { fn: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const pending = opts?.pending ?? [pendingSuggestion];
  const awaiting = opts?.awaiting ?? pending.length;
  const sentToday = opts?.sentToday ?? 0;
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    if (url === "/api/x/replies" && (!init || init.method !== "POST")) {
      return new Response(
        JSON.stringify({ ok: true, pending, sentToday, awaiting }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "/api/x/replies" && init?.method === "POST") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "/api/x/mentions" && init?.method === "POST") {
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fn, calls };
}

const originalFetch = globalThis.fetch;
let fetchState: ReturnType<typeof makeFetchMock>;

beforeEach(() => {
  fetchState = makeFetchMock();
  globalThis.fetch = fetchState.fn;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("RepliesTab fetches /api/x/replies on mount", async () => {
  render(<RepliesTab />);
  await waitFor(() => {
    expect(
      fetchState.calls.some(
        (c) => c.url === "/api/x/replies" && (!c.init || c.init.method !== "POST"),
      ),
    ).toBe(true);
  });
});

test("RepliesTab toolbar renders Awaiting/Suggested/Sent today stats", async () => {
  fetchState = makeFetchMock({
    pending: [pendingSuggestion, { ...pendingSuggestion, id: "rep_2" }],
    awaiting: 2,
    sentToday: 5,
  });
  globalThis.fetch = fetchState.fn;

  const { container } = render(<RepliesTab />);
  await waitFor(() => {
    const text = container.textContent ?? "";
    expect(text).toContain("Awaiting");
    expect(text).toContain("Suggested");
    expect(text).toContain("Sent today");
    expect(text).toMatch(/Awaiting[^0-9]*2/);
    expect(text).toMatch(/Sent today[^0-9]*5/);
  });
});

test("RepliesTab renders a ReplyCard per pending suggestion", async () => {
  fetchState = makeFetchMock({
    pending: [
      pendingSuggestion,
      { ...pendingSuggestion, id: "rep_2", originalText: "second one" },
    ],
    awaiting: 2,
  });
  globalThis.fetch = fetchState.fn;

  const { container } = render(<RepliesTab />);
  await waitFor(() => {
    const cards = container.querySelectorAll('[data-testid="reply-card"]');
    expect(cards.length).toBe(2);
    expect(container.textContent).toContain("what's brutalism?");
    expect(container.textContent).toContain("second one");
  });
});

test("RepliesTab mute-keyword form POSTs {action:'mute-keyword', keyword}", async () => {
  const { container } = render(<RepliesTab />);
  await waitFor(() => {
    expect(
      fetchState.calls.some((c) => c.url === "/api/x/replies"),
    ).toBe(true);
  });

  const muteInput = container.querySelector(
    'input[data-testid="replies-mute-input"]',
  ) as HTMLInputElement;
  const muteBtn = container.querySelector(
    'button[data-testid="replies-mute-submit"]',
  ) as HTMLButtonElement;
  expect(muteInput).toBeTruthy();
  expect(muteBtn).toBeTruthy();

  fireEvent.change(muteInput, { target: { value: "spammyword" } });
  fireEvent.click(muteBtn);

  await waitFor(() => {
    const post = fetchState.calls.find(
      (c) => c.url === "/api/x/replies" && c.init?.method === "POST",
    );
    expect(post).toBeTruthy();
    const body = JSON.parse(post!.init!.body as string);
    expect(body).toEqual({ action: "mute-keyword", keyword: "spammyword" });
  });

  await waitFor(() => {
    expect(muteInput.value).toBe("");
  });
});

test("RepliesTab Trigger scrape POSTs {action:'scrape'} to /api/x/mentions", async () => {
  const { container } = render(<RepliesTab />);
  await waitFor(() => {
    expect(fetchState.calls.some((c) => c.url === "/api/x/replies")).toBe(true);
  });

  const scrapeBtn = container.querySelector(
    'button[data-testid="replies-trigger-scrape"]',
  ) as HTMLButtonElement;
  expect(scrapeBtn).toBeTruthy();
  fireEvent.click(scrapeBtn);

  await waitFor(() => {
    const post = fetchState.calls.find(
      (c) => c.url === "/api/x/mentions" && c.init?.method === "POST",
    );
    expect(post).toBeTruthy();
    const body = JSON.parse(post!.init!.body as string);
    expect(body).toEqual({ action: "scrape" });
  });
});

test("RepliesTab Reply settings button is disabled and titled 'not yet wired'", async () => {
  const { container } = render(<RepliesTab />);
  const settings = container.querySelector(
    'button[data-testid="replies-settings"]',
  ) as HTMLButtonElement;
  expect(settings).toBeTruthy();
  expect(settings.disabled).toBe(true);
  expect(settings.title).toBe("not yet wired");
});

test("RepliesTab polls every 8s", async () => {
  render(<RepliesTab />);
  await waitFor(() => {
    expect(
      fetchState.calls.filter((c) => c.url === "/api/x/replies").length,
    ).toBeGreaterThanOrEqual(1);
  });
  const initial = fetchState.calls.filter((c) => c.url === "/api/x/replies").length;
  await new Promise((r) => setTimeout(r, 8200));
  const after = fetchState.calls.filter((c) => c.url === "/api/x/replies").length;
  expect(after).toBeGreaterThan(initial);
}, 12000);

test("RepliesTab cancels polling on unmount", async () => {
  const { unmount } = render(<RepliesTab />);
  await waitFor(() => {
    expect(fetchState.calls.some((c) => c.url === "/api/x/replies")).toBe(true);
  });
  unmount();
  const before = fetchState.calls.filter((c) => c.url === "/api/x/replies").length;
  await new Promise((r) => setTimeout(r, 8200));
  const after = fetchState.calls.filter((c) => c.url === "/api/x/replies").length;
  expect(after).toBe(before);
}, 12000);

test("RepliesTab shows empty state when no pending suggestions", async () => {
  fetchState = makeFetchMock({ pending: [], awaiting: 0 });
  globalThis.fetch = fetchState.fn;

  const { container } = render(<RepliesTab />);
  await waitFor(() => {
    expect(container.querySelectorAll('[data-testid="reply-card"]').length).toBe(0);
    expect(container.textContent?.toLowerCase()).toContain("no pending");
  });
});
