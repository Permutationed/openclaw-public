import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor } from "@testing-library/react";
import { PostingQueueTab } from "./PostingQueueTab";
import type { Draft } from "@/lib/x-likes/types";

const pendingA: Draft = {
  id: "p1",
  text: "pending one",
  status: "pending",
  createdAt: "2026-05-04T12:00:00.000Z",
};
const pendingB: Draft = {
  id: "p2",
  text: "pending two",
  status: "pending",
  createdAt: "2026-05-04T11:00:00.000Z",
};
const sentA: Draft = {
  id: "s1",
  text: "sent one",
  status: "sent",
  createdAt: "2026-05-04T10:00:00.000Z",
  sentAt: "2026-05-04T10:01:00.000Z",
};
const sentB: Draft = {
  id: "s2",
  text: "sent two",
  status: "sent",
  createdAt: "2026-05-04T09:00:00.000Z",
  sentAt: "2026-05-04T09:01:00.000Z",
};
const rejected: Draft = {
  id: "r1",
  text: "rejected one",
  status: "rejected",
  createdAt: "2026-05-04T08:00:00.000Z",
  rejectedAt: "2026-05-04T08:30:00.000Z",
};

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function makeFetchMock(): { fn: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    if (url.startsWith("/api/x-likes/drafts") && (!init || init.method !== "POST")) {
      return new Response(
        JSON.stringify({
          ok: true,
          drafts: [pendingA, pendingB, sentA, sentB, rejected],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "/api/x-likes/run" && init?.method === "POST") {
      return new Response(
        JSON.stringify({ ok: true, result: {} }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "/api/x-likes/drafts" && init?.method === "POST") {
      return new Response(JSON.stringify({ ok: true }), {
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
  globalThis.fetch = originalFetch;
});

test("PostingQueueTab fetches drafts on mount", async () => {
  render(<PostingQueueTab />);
  await waitFor(() => {
    expect(
      fetchState.calls.some((c) =>
        c.url.startsWith("/api/x-likes/drafts") &&
        (!c.init || c.init.method !== "POST"),
      ),
    ).toBe(true);
  });
});

test("PostingQueueTab renders pending drafts in left column and recent sent in right column", async () => {
  const { container } = render(<PostingQueueTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("pending one");
    expect(container.textContent).toContain("pending two");
    expect(container.textContent).toContain("sent one");
    expect(container.textContent).toContain("sent two");
  });
  // Pending column wraps the DraftCards via data-testid="pending-column".
  const pendingCol = container.querySelector(
    '[data-testid="pending-column"]',
  ) as HTMLElement;
  const recentCol = container.querySelector(
    '[data-testid="recent-column"]',
  ) as HTMLElement;
  expect(pendingCol).toBeTruthy();
  expect(recentCol).toBeTruthy();
  expect(pendingCol.textContent).toContain("pending one");
  expect(pendingCol.textContent).toContain("pending two");
  expect(recentCol.textContent).toContain("sent one");
  expect(recentCol.textContent).toContain("sent two");
  // Rejected drafts are NOT shown in either column.
  expect(pendingCol.textContent).not.toContain("rejected one");
  expect(recentCol.textContent).not.toContain("rejected one");
});

test("PostingQueueTab composer textarea char counter shows X/280 and turns 'warn' colored at >260", async () => {
  const { container } = render(<PostingQueueTab />);
  await waitFor(() => {
    expect(fetchState.calls.length).toBeGreaterThan(0);
  });

  const textarea = container.querySelector(
    '[data-testid="composer-textarea"]',
  ) as HTMLTextAreaElement;
  expect(textarea).toBeTruthy();

  const counter = container.querySelector(
    '[data-testid="composer-counter"]',
  ) as HTMLElement;
  expect(counter).toBeTruthy();
  expect(counter.textContent).toContain("0/280");

  // Below threshold → no warn class.
  fireEvent.change(textarea, { target: { value: "a".repeat(100) } });
  await waitFor(() => {
    expect(counter.textContent).toContain("100/280");
  });
  expect(counter.className).not.toContain("text-warn");

  // Above threshold (>260) → warn class.
  fireEvent.change(textarea, { target: { value: "a".repeat(265) } });
  await waitFor(() => {
    expect(counter.textContent).toContain("265/280");
  });
  expect(counter.className).toContain("text-warn");
});

test("PostingQueueTab Generate draft button posts {action:'generate-drafts', force:true}", async () => {
  const { container } = render(<PostingQueueTab />);
  await waitFor(() => {
    expect(fetchState.calls.length).toBeGreaterThan(0);
  });

  const btn = container.querySelector(
    '[data-testid="composer-generate"]',
  ) as HTMLButtonElement;
  expect(btn).toBeTruthy();
  fireEvent.click(btn);

  await waitFor(() => {
    const post = fetchState.calls.find(
      (c) => c.url === "/api/x-likes/run" && c.init?.method === "POST",
    );
    expect(post).toBeTruthy();
    const body = JSON.parse(post!.init!.body as string);
    expect(body).toEqual({ action: "generate-drafts", force: true });
  });
});

test("PostingQueueTab Save as draft and Schedule post are disabled with title='not yet wired'", async () => {
  const { container } = render(<PostingQueueTab />);
  await waitFor(() => {
    expect(fetchState.calls.length).toBeGreaterThan(0);
  });

  const save = container.querySelector(
    '[data-testid="composer-save"]',
  ) as HTMLButtonElement;
  const schedule = container.querySelector(
    '[data-testid="composer-schedule"]',
  ) as HTMLButtonElement;

  expect(save).toBeTruthy();
  expect(save.disabled).toBe(true);
  expect(save.title).toBe("not yet wired");

  expect(schedule).toBeTruthy();
  expect(schedule.disabled).toBe(true);
  expect(schedule.title).toBe("not yet wired");
});

test("PostingQueueTab refreshes drafts after a successful card action", async () => {
  const { container } = render(<PostingQueueTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("pending one");
  });

  const initialGets = fetchState.calls.filter(
    (c) => c.url.startsWith("/api/x-likes/drafts") && (!c.init || c.init.method !== "POST"),
  ).length;

  // Click the approve button on the first pending DraftCard.
  const approveBtns = container.querySelectorAll(
    '[data-testid="draft-approve"]',
  ) as NodeListOf<HTMLButtonElement>;
  expect(approveBtns.length).toBeGreaterThan(0);
  fireEvent.click(approveBtns[0]!);

  await waitFor(() => {
    const followupGets = fetchState.calls.filter(
      (c) => c.url.startsWith("/api/x-likes/drafts") && (!c.init || c.init.method !== "POST"),
    ).length;
    expect(followupGets).toBeGreaterThan(initialGets);
  });
});

test("PostingQueueTab limits recent posts column to last 5 sent", async () => {
  const manySent: Draft[] = Array.from({ length: 8 }, (_, i) => ({
    id: `s${i}`,
    text: `sent ${i}`,
    status: "sent",
    createdAt: `2026-05-04T0${i}:00:00.000Z`,
    sentAt: `2026-05-04T0${i}:01:00.000Z`,
  }));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith("/api/x-likes/drafts") && (!init || init.method !== "POST")) {
      return new Response(
        JSON.stringify({ ok: true, drafts: manySent }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const { container } = render(<PostingQueueTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("sent 7");
  });
  const recentCol = container.querySelector(
    '[data-testid="recent-column"]',
  ) as HTMLElement;
  // Newest 5 (7..3); 0..2 must NOT appear in the recent column.
  expect(recentCol.textContent).toContain("sent 7");
  expect(recentCol.textContent).toContain("sent 3");
  expect(recentCol.textContent).not.toContain("sent 2");
  expect(recentCol.textContent).not.toContain("sent 0");
});
