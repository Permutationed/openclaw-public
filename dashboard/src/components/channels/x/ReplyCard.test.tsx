import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor } from "@testing-library/react";
import { ReplyCard } from "./ReplyCard";
import type { ReplySuggestion } from "@/lib/x/replies";

const baseSuggestion: ReplySuggestion = {
  id: "rep_1",
  mentionId: "mention_1",
  mentionTweetId: "tweet_1",
  authorHandle: "alice",
  authorName: "Alice",
  originalText: "what is brutalist design?",
  originalUrl: "https://x.com/alice/status/1",
  suggestedReply: "brutalism foregrounds raw materials and structure",
  confidence: 0.85,
  usedKbIds: ["kb-1", "kb-2"],
  status: "pending",
  createdAt: "2026-05-04T12:00:00.000Z",
};

const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  ) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("ReplyCard renders original text and pre-fills the suggested reply", () => {
  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={() => {}} />,
  );
  expect(container.textContent).toContain("what is brutalist design?");
  const textarea = container.querySelector(
    '[data-testid="reply-edit-textarea"]',
  ) as HTMLTextAreaElement;
  expect(textarea).toBeTruthy();
  expect(textarea.value).toBe(
    "brutalism foregrounds raw materials and structure",
  );
});

test("ReplyCard renders @handle linking to author profile in a new tab", () => {
  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={() => {}} />,
  );
  const link = container.querySelector(
    '[data-testid="reply-author-link"]',
  ) as HTMLAnchorElement;
  expect(link).toBeTruthy();
  expect(link.getAttribute("href")).toBe("https://x.com/alice");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.textContent).toContain("@alice");
});

test("ReplyCard shows X badge and KB sources count", () => {
  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={() => {}} />,
  );
  expect(container.textContent).toContain("X");
  expect(container.textContent).toContain("2");
  expect(container.textContent?.toLowerCase()).toContain("kb");
});

test("ReplyCard confidence pill: ok when > 0.7", () => {
  const { container } = render(
    <ReplyCard
      suggestion={{ ...baseSuggestion, confidence: 0.85 }}
      onChanged={() => {}}
    />,
  );
  const pill = container.querySelector(
    '[data-testid="reply-confidence-pill"]',
  ) as HTMLElement;
  expect(pill).toBeTruthy();
  expect(pill.className).toContain("bg-ok");
});

test("ReplyCard confidence pill: warn when 0.3 <= conf <= 0.7", () => {
  const { container } = render(
    <ReplyCard
      suggestion={{ ...baseSuggestion, confidence: 0.5 }}
      onChanged={() => {}}
    />,
  );
  const pill = container.querySelector(
    '[data-testid="reply-confidence-pill"]',
  ) as HTMLElement;
  expect(pill.className).toContain("bg-warn");
});

test("ReplyCard confidence pill: default when conf < 0.3", () => {
  const { container } = render(
    <ReplyCard
      suggestion={{ ...baseSuggestion, confidence: 0.1 }}
      onChanged={() => {}}
    />,
  );
  const pill = container.querySelector(
    '[data-testid="reply-confidence-pill"]',
  ) as HTMLElement;
  // default variant has bg-surface, NOT bg-ok or bg-warn
  expect(pill.className).not.toContain("bg-ok");
  expect(pill.className).not.toContain("bg-warn");
});

test("ReplyCard skip button POSTs {action:'skip', id}", async () => {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={() => {}} />,
  );
  const skip = container.querySelector(
    '[data-testid="reply-skip"]',
  ) as HTMLButtonElement;
  fireEvent.click(skip);
  await waitFor(() => {
    expect(fetchMock).toHaveBeenCalled();
  });
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("/api/x/replies");
  expect(init?.method).toBe("POST");
  const body = JSON.parse(init?.body as string);
  expect(body).toEqual({ action: "skip", id: "rep_1" });
});

test("ReplyCard send button POSTs {action:'send', id} when text is unchanged", async () => {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={() => {}} />,
  );
  const send = container.querySelector(
    '[data-testid="reply-send"]',
  ) as HTMLButtonElement;
  fireEvent.click(send);
  await waitFor(() => {
    expect(fetchMock).toHaveBeenCalled();
  });
  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  const body = JSON.parse(init?.body as string);
  expect(body).toEqual({ action: "send", id: "rep_1" });
  expect(body.editedText).toBeUndefined();
});

test("ReplyCard send button POSTs {action:'send', id, editedText} when text was edited", async () => {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={() => {}} />,
  );
  const textarea = container.querySelector(
    '[data-testid="reply-edit-textarea"]',
  ) as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "totally new reply text" } });

  const send = container.querySelector(
    '[data-testid="reply-send"]',
  ) as HTMLButtonElement;
  fireEvent.click(send);

  await waitFor(() => {
    expect(fetchMock).toHaveBeenCalled();
  });
  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  const body = JSON.parse(init?.body as string);
  expect(body).toEqual({
    action: "send",
    id: "rep_1",
    editedText: "totally new reply text",
  });
});

test("ReplyCard Edit & save is disabled when textarea matches suggestedReply", () => {
  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={() => {}} />,
  );
  const editSave = container.querySelector(
    '[data-testid="reply-edit-save"]',
  ) as HTMLButtonElement;
  expect(editSave).toBeTruthy();
  expect(editSave.disabled).toBe(true);
});

test("ReplyCard Edit & save POSTs {action:'edit', id, editedText} when text differs", async () => {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={() => {}} />,
  );
  const textarea = container.querySelector(
    '[data-testid="reply-edit-textarea"]',
  ) as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "edited reply body" } });

  const editSave = container.querySelector(
    '[data-testid="reply-edit-save"]',
  ) as HTMLButtonElement;
  expect(editSave.disabled).toBe(false);
  fireEvent.click(editSave);

  await waitFor(() => {
    expect(fetchMock).toHaveBeenCalled();
  });
  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  const body = JSON.parse(init?.body as string);
  expect(body).toEqual({
    action: "edit",
    id: "rep_1",
    editedText: "edited reply body",
  });
});

test("ReplyCard char counter turns warn when over 280 chars", () => {
  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={() => {}} />,
  );
  const textarea = container.querySelector(
    '[data-testid="reply-edit-textarea"]',
  ) as HTMLTextAreaElement;
  const longText = "x".repeat(290);
  fireEvent.change(textarea, { target: { value: longText } });
  const counter = container.querySelector(
    '[data-testid="reply-char-counter"]',
  ) as HTMLElement;
  expect(counter).toBeTruthy();
  expect(counter.textContent).toContain("290");
  expect(counter.className).toContain("text-warn");
});

test("ReplyCard calls onChanged after a successful send", async () => {
  const onChanged = mock(() => {});
  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={onChanged} />,
  );
  const send = container.querySelector(
    '[data-testid="reply-send"]',
  ) as HTMLButtonElement;
  fireEvent.click(send);
  await waitFor(() => {
    expect(onChanged).toHaveBeenCalled();
  });
});

test("M13 — ReplyCard disables Edit & save and Send when over 280 chars", () => {
  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={() => {}} />,
  );
  const textarea = container.querySelector(
    '[data-testid="reply-edit-textarea"]',
  ) as HTMLTextAreaElement;
  // 281 chars, definitely > 280
  fireEvent.change(textarea, { target: { value: "y".repeat(281) } });
  const editSave = container.querySelector(
    '[data-testid="reply-edit-save"]',
  ) as HTMLButtonElement;
  const send = container.querySelector(
    '[data-testid="reply-send"]',
  ) as HTMLButtonElement;
  expect(editSave.disabled).toBe(true);
  expect(send.disabled).toBe(true);
});

test("M13 — ReplyCard send handler does not POST when over limit", async () => {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={() => {}} />,
  );
  const textarea = container.querySelector(
    '[data-testid="reply-edit-textarea"]',
  ) as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "z".repeat(281) } });

  const send = container.querySelector(
    '[data-testid="reply-send"]',
  ) as HTMLButtonElement;
  // Even if the disabled attribute is bypassed, the click handler must
  // refuse to POST when overLimit.
  fireEvent.click(send);
  // Allow microtasks to settle.
  await Promise.resolve();
  expect(fetchMock).not.toHaveBeenCalled();
});

test("ReplyCard surfaces an error when the request fails", async () => {
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify({ ok: false, error: "router rejected" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    }),
  ) as unknown as typeof fetch;

  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={() => {}} />,
  );
  const send = container.querySelector(
    '[data-testid="reply-send"]',
  ) as HTMLButtonElement;
  fireEvent.click(send);

  await waitFor(() => {
    expect(container.textContent).toContain("router rejected");
  });
});

test("char counter agrees with overLimit validator for emoji-heavy input", () => {
  // 141 emoji = 141 Unicode code points (under 280) but 282 UTF-16 units (over 280).
  // With the bug: counter reads "282/280" but overLimit says false → mismatch.
  // With the fix: counter reads "141/280" → both agree it's under the limit.
  const emojiText = "🎉".repeat(141);

  const { container } = render(
    <ReplyCard suggestion={baseSuggestion} onChanged={() => {}} />,
  );
  const textarea = container.querySelector(
    '[data-testid="reply-edit-textarea"]',
  ) as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: emojiText } });

  const counter = container.querySelector(
    '[data-testid="reply-char-counter"]',
  ) as HTMLElement;
  const send = container.querySelector(
    '[data-testid="reply-send"]',
  ) as HTMLButtonElement;

  // Counter must show the codepoint count (141), not the UTF-16 length (282).
  expect(counter.textContent).toBe("141/280");
  // Send button must be enabled because 141 codepoints is under the 280 limit.
  expect(send.disabled).toBe(false);
});
