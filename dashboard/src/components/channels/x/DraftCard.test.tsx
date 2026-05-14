import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor } from "@testing-library/react";
import { DraftCard } from "./DraftCard";
import type { Draft } from "@/lib/x-likes/types";

const pendingDraft: Draft = {
  id: "draft_1",
  text: "this is a pending draft about brutalism in design",
  status: "pending",
  createdAt: "2026-05-04T12:00:00.000Z",
};

const sentDraft: Draft = {
  id: "draft_2",
  text: "this draft was sent",
  status: "sent",
  createdAt: "2026-05-04T11:00:00.000Z",
  sentAt: "2026-05-04T11:05:00.000Z",
  postedUrl: "https://x.com/me/status/123",
  postedTweetId: "123",
};

const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify({ ok: true, draft: pendingDraft }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  ) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("DraftCard renders draft text", () => {
  const { container } = render(
    <DraftCard draft={pendingDraft} onChanged={() => {}} />,
  );
  expect(container.textContent).toContain(
    "this is a pending draft about brutalism in design",
  );
});

test("DraftCard renders 4 buttons on a pending draft", () => {
  const { container } = render(
    <DraftCard draft={pendingDraft} onChanged={() => {}} />,
  );
  expect(
    container.querySelector('[data-testid="draft-edit"]'),
  ).toBeTruthy();
  expect(
    container.querySelector('[data-testid="draft-skip"]'),
  ).toBeTruthy();
  expect(
    container.querySelector('[data-testid="draft-post-now"]'),
  ).toBeTruthy();
  expect(
    container.querySelector('[data-testid="draft-approve"]'),
  ).toBeTruthy();
});

test("DraftCard skip button posts {action:'reject'}", async () => {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
  const { container } = render(
    <DraftCard draft={pendingDraft} onChanged={() => {}} />,
  );
  const skip = container.querySelector(
    '[data-testid="draft-skip"]',
  ) as HTMLButtonElement;
  fireEvent.click(skip);

  await waitFor(() => {
    expect(fetchMock).toHaveBeenCalled();
  });
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("/api/x-likes/drafts");
  expect(init?.method).toBe("POST");
  const body = JSON.parse(init?.body as string);
  expect(body).toEqual({ action: "reject", id: "draft_1" });
});

test("DraftCard approve button posts {action:'approve'} (no priority)", async () => {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
  const { container } = render(
    <DraftCard draft={pendingDraft} onChanged={() => {}} />,
  );
  const approve = container.querySelector(
    '[data-testid="draft-approve"]',
  ) as HTMLButtonElement;
  fireEvent.click(approve);

  await waitFor(() => {
    expect(fetchMock).toHaveBeenCalled();
  });
  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  const body = JSON.parse(init?.body as string);
  expect(body).toEqual({ action: "approve", id: "draft_1" });
  expect(body.priority).toBeUndefined();
});

test("DraftCard post-now first click does NOT fire fetch (arms confirmation)", async () => {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
  const { container } = render(
    <DraftCard draft={pendingDraft} onChanged={() => {}} />,
  );
  const postNow = container.querySelector(
    '[data-testid="draft-post-now"]',
  ) as HTMLButtonElement;
  expect(postNow.textContent).toContain("Post now");
  fireEvent.click(postNow);

  // Label flips to confirmation prompt; no request fired yet.
  expect(postNow.textContent).toContain("Tap again");
  expect(fetchMock).not.toHaveBeenCalled();
});

test("DraftCard post-now second click posts {action:'approve', priority:'now'}", async () => {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
  const { container } = render(
    <DraftCard draft={pendingDraft} onChanged={() => {}} />,
  );
  const postNow = container.querySelector(
    '[data-testid="draft-post-now"]',
  ) as HTMLButtonElement;
  // First click arms confirmation.
  fireEvent.click(postNow);
  expect(fetchMock).not.toHaveBeenCalled();
  // Second click within the confirmation window actually posts.
  fireEvent.click(postNow);

  await waitFor(() => {
    expect(fetchMock).toHaveBeenCalled();
  });
  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  const body = JSON.parse(init?.body as string);
  expect(body).toEqual({
    action: "approve",
    id: "draft_1",
    priority: "now",
  });
});

test("DraftCard post-now confirmation expires after timeout (no fetch on later click)", async () => {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
  const { container } = render(
    <DraftCard draft={pendingDraft} onChanged={() => {}} />,
  );
  const postNow = container.querySelector(
    '[data-testid="draft-post-now"]',
  ) as HTMLButtonElement;

  // First click arms.
  fireEvent.click(postNow);
  expect(postNow.textContent).toContain("Tap again");

  // Wait longer than the 3s confirmation window — button reverts to "Post now"
  // and a subsequent click only re-arms instead of firing.
  await new Promise((r) => setTimeout(r, 3200));
  expect(postNow.textContent).toContain("Post now");

  fireEvent.click(postNow);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(postNow.textContent).toContain("Tap again");
}, 8000);

test("DraftCard edit button reveals textarea + Save edits, which posts edit-and-approve", async () => {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
  const { container } = render(
    <DraftCard draft={pendingDraft} onChanged={() => {}} />,
  );
  const edit = container.querySelector(
    '[data-testid="draft-edit"]',
  ) as HTMLButtonElement;
  fireEvent.click(edit);

  const textarea = container.querySelector(
    '[data-testid="draft-edit-textarea"]',
  ) as HTMLTextAreaElement;
  expect(textarea).toBeTruthy();
  // pre-populated with current text
  expect(textarea.value).toBe(pendingDraft.text);

  fireEvent.change(textarea, { target: { value: "edited text content" } });
  const saveEdits = container.querySelector(
    '[data-testid="draft-save-edits"]',
  ) as HTMLButtonElement;
  expect(saveEdits).toBeTruthy();
  fireEvent.click(saveEdits);

  await waitFor(() => {
    expect(fetchMock).toHaveBeenCalled();
  });
  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  const body = JSON.parse(init?.body as string);
  expect(body).toEqual({
    action: "edit-and-approve",
    id: "draft_1",
    editedText: "edited text content",
  });
});

test("DraftCard calls onChanged after a successful action", async () => {
  const onChanged = mock(() => {});
  const { container } = render(
    <DraftCard draft={pendingDraft} onChanged={onChanged} />,
  );
  const approve = container.querySelector(
    '[data-testid="draft-approve"]',
  ) as HTMLButtonElement;
  fireEvent.click(approve);

  await waitFor(() => {
    expect(onChanged).toHaveBeenCalled();
  });
});

test("DraftCard surfaces an error when the request fails", async () => {
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify({ ok: false, error: "filter rejected" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    }),
  ) as unknown as typeof fetch;

  const { container } = render(
    <DraftCard draft={pendingDraft} onChanged={() => {}} />,
  );
  const approve = container.querySelector(
    '[data-testid="draft-approve"]',
  ) as HTMLButtonElement;
  fireEvent.click(approve);

  await waitFor(() => {
    expect(container.textContent).toContain("filter rejected");
  });
});

test("DraftCard non-pending draft renders a compact recent-post row (no action buttons)", () => {
  const { container } = render(
    <DraftCard draft={sentDraft} onChanged={() => {}} />,
  );
  expect(container.querySelector('[data-testid="draft-edit"]')).toBeNull();
  expect(container.querySelector('[data-testid="draft-skip"]')).toBeNull();
  expect(container.querySelector('[data-testid="draft-post-now"]')).toBeNull();
  expect(container.querySelector('[data-testid="draft-approve"]')).toBeNull();
  expect(container.textContent).toContain("this draft was sent");
});

test("DraftCard post-now is visually distinguishable from approve (different bg color class)", () => {
  const { container } = render(
    <DraftCard draft={pendingDraft} onChanged={() => {}} />,
  );
  const postNow = container.querySelector(
    '[data-testid="draft-post-now"]',
  ) as HTMLButtonElement;
  const approve = container.querySelector(
    '[data-testid="draft-approve"]',
  ) as HTMLButtonElement;
  // Sanity: must not share the exact same className list (different variant or override).
  expect(postNow.className).not.toBe(approve.className);
});
