import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor } from "@testing-library/react";
import { KnowledgeBaseTab } from "./KnowledgeBaseTab";
import type { KbEntry } from "@/lib/x-likes/types";

const includedEntry: KbEntry = {
  id: "inc-1",
  tweetId: "1",
  text: "included one",
  authorHandle: "alice",
  source: "like",
  status: "included",
  addedAt: "2026-05-04T12:00:00.000Z",
};

const excludedEntry: KbEntry = {
  id: "exc-1",
  tweetId: "2",
  text: "excluded one",
  authorHandle: "bob",
  source: "manual",
  status: "excluded",
  addedAt: "2026-05-04T11:00:00.000Z",
  excludedAt: "2026-05-04T12:30:00.000Z",
};

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function makeFetchMock(): {
  fn: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    if (url.startsWith("/api/x-likes/kb") && (!init || init.method !== "POST")) {
      const isExcluded = url.includes("status=excluded");
      const entries = isExcluded ? [excludedEntry] : [includedEntry];
      return new Response(
        JSON.stringify({ ok: true, entries, total: entries.length, limit: 100, offset: 0 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "/api/x-likes/kb" && init?.method === "POST") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "/api/x-likes/run" && init?.method === "POST") {
      return new Response(
        JSON.stringify({ ok: true, imported: 0, scraped: 0, result: {} }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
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
  globalThis.fetch = originalFetch;
});

test("KnowledgeBaseTab fetches both included and excluded on mount", async () => {
  render(<KnowledgeBaseTab />);
  await waitFor(() => {
    const urls = fetchState.calls.map((c) => c.url);
    expect(urls.some((u) => u.includes("/api/x-likes/kb") && u.includes("status=included") && u.includes("limit=100"))).toBe(true);
    expect(urls.some((u) => u.includes("/api/x-likes/kb") && u.includes("status=excluded") && u.includes("limit=100"))).toBe(true);
  });
});

test("KnowledgeBaseTab renders included and excluded entries together", async () => {
  const { container } = render(<KnowledgeBaseTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("included one");
    expect(container.textContent).toContain("excluded one");
  });
});

test("KnowledgeBaseTab debounced search triggers refetch with ?search=", async () => {
  const { container } = render(<KnowledgeBaseTab />);
  await waitFor(() => {
    expect(fetchState.calls.some((c) => c.url.includes("status=included"))).toBe(true);
  });

  const initialCount = fetchState.calls.length;
  const searchInput = container.querySelector(
    'input[data-testid="kb-search"]',
  ) as HTMLInputElement;
  expect(searchInput).toBeTruthy();
  fireEvent.change(searchInput, { target: { value: "brutalism" } });

  await waitFor(
    () => {
      const newCalls = fetchState.calls.slice(initialCount);
      const hasSearch = newCalls.some(
        (c) =>
          c.url.includes("/api/x-likes/kb") &&
          c.url.includes("search=brutalism"),
      );
      expect(hasSearch).toBe(true);
    },
    { timeout: 2000 },
  );
});

test("KnowledgeBaseTab add-by-URL form posts the right body and clears input", async () => {
  const { container } = render(<KnowledgeBaseTab />);
  await waitFor(() => {
    expect(fetchState.calls.some((c) => c.url.includes("status=included"))).toBe(true);
  });

  const urlInput = container.querySelector(
    'input[data-testid="kb-add-url"]',
  ) as HTMLInputElement;
  const addBtn = container.querySelector(
    'button[data-testid="kb-add-submit"]',
  ) as HTMLButtonElement;
  expect(urlInput).toBeTruthy();
  expect(addBtn).toBeTruthy();

  fireEvent.change(urlInput, {
    target: { value: "https://x.com/alice/status/9999" },
  });
  fireEvent.click(addBtn);

  await waitFor(() => {
    const post = fetchState.calls.find(
      (c) => c.url === "/api/x-likes/kb" && c.init?.method === "POST",
    );
    expect(post).toBeTruthy();
    const body = JSON.parse(post!.init!.body as string);
    expect(body).toEqual({
      action: "add-by-url",
      url: "https://x.com/alice/status/9999",
    });
  });

  await waitFor(() => {
    expect(urlInput.value).toBe("");
  });
});

test("KnowledgeBaseTab refresh-all button posts poll-likes", async () => {
  const { container } = render(<KnowledgeBaseTab />);
  await waitFor(() => {
    expect(fetchState.calls.some((c) => c.url.includes("status=included"))).toBe(true);
  });

  const refreshBtn = container.querySelector(
    'button[data-testid="kb-refresh-all"]',
  ) as HTMLButtonElement;
  expect(refreshBtn).toBeTruthy();
  fireEvent.click(refreshBtn);

  await waitFor(() => {
    const post = fetchState.calls.find(
      (c) => c.url === "/api/x-likes/run" && c.init?.method === "POST",
    );
    expect(post).toBeTruthy();
    const body = JSON.parse(post!.init!.body as string);
    expect(body).toEqual({ action: "poll-likes" });
  });
});

test("KnowledgeBaseTab surfaces error when refresh-all fails", async () => {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    if (url.startsWith("/api/x-likes/kb") && (!init || init.method !== "POST")) {
      const isExcluded = url.includes("status=excluded");
      const entries = isExcluded ? [excludedEntry] : [includedEntry];
      return new Response(
        JSON.stringify({ ok: true, entries, total: entries.length, limit: 100, offset: 0 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "/api/x-likes/run" && init?.method === "POST") {
      return new Response(
        JSON.stringify({ ok: false, error: "scrape failed" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const { container } = render(<KnowledgeBaseTab />);
  await waitFor(() => {
    expect(calls.some((c) => c.url.includes("status=included"))).toBe(true);
  });

  const refreshBtn = container.querySelector(
    'button[data-testid="kb-refresh-all"]',
  ) as HTMLButtonElement;
  expect(refreshBtn).toBeTruthy();
  fireEvent.click(refreshBtn);

  await waitFor(() => {
    expect(container.textContent).toContain("scrape failed");
  });
});

test("KnowledgeBaseTab applies opacity-50 to excluded entries", async () => {
  const { container } = render(<KnowledgeBaseTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("excluded one");
  });
  const cards = Array.from(container.querySelectorAll('[data-testid="kb-card"]')) as HTMLElement[];
  const excluded = cards.find((c) => c.textContent?.includes("excluded one"));
  expect(excluded).toBeTruthy();
  expect(excluded!.className).toContain("opacity-50");
});
