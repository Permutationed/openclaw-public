import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor, act } from "@testing-library/react";
import { EmailClient } from "./EmailClient";
import type { EmailRowData } from "./EmailRow";
import type { EmailThreadData } from "./EmailThread";

interface MockState {
  queuePosts: number;
  resolvers: Array<{ resolve: () => void; aborted?: boolean }>;
}

function makeFetchMock(state: MockState): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/api/channels/email/queue") && init?.method === "POST") {
      state.queuePosts += 1;
      let resolveFn!: () => void;
      const gate = new Promise<void>((res) => (resolveFn = res));
      state.resolvers.push({ resolve: resolveFn });
      await gate;
      return new Response(JSON.stringify({ messageId: "msg-x" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const originalFetch = globalThis.fetch;
let state: MockState;

beforeEach(() => {
  state = { queuePosts: 0, resolvers: [] };
  globalThis.fetch = makeFetchMock(state);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const emails: EmailRowData[] = [
  { id: "t1", from: "alice@x.com", time: "9:00", subject: "Test thread", unread: false },
];

const threadMap: Record<string, EmailThreadData> = {
  t1: {
    id: "t1",
    subject: "Test thread",
    participants: "alice, you",
    replyTo: ["alice@example.com"],
    messageCount: 1,
    startedAt: "2026-05-04",
    messages: [
      {
        id: "m1",
        from: "alice@x.com",
        meta: "today",
        body: "Hello there",
      } as never,
    ],
  },
};

test("M12: EmailClient — rapid double-click on Forward Send only fires one POST", async () => {
  const { container } = render(
    <EmailClient emails={emails} threadMap={threadMap} defaultId="t1" />,
  );

  // Open the forward modal by pressing 'f' (the keyboard shortcut). Use a
  // window-level keydown so the EmailClient handler picks it up.
  await act(async () => {
    fireEvent.keyDown(window, { key: "f" });
  });
  // Modal should now be open.
  await waitFor(() => {
    const modal = container.querySelector(
      '[data-testid="email-forward-modal"]',
    );
    expect(modal).toBeTruthy();
  });

  // Type a recipient and locate the modal's Send button.
  const toInput = container.querySelector(
    '[data-testid="email-forward-to"]',
  ) as HTMLInputElement;
  await act(async () => {
    fireEvent.change(toInput, { target: { value: "carlos@example.com" } });
  });

  // Find the Send button inside the modal (the modal has its own
  // ComposeStrip with the Send button).
  const modal = container.querySelector(
    '[data-testid="email-forward-modal"]',
  ) as HTMLElement;
  const buttons = Array.from(
    modal.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const sendBtn = buttons.find((b) =>
    /send via outlook/i.test(b.textContent ?? ""),
  )!;
  expect(sendBtn).toBeTruthy();

  // Double-click rapidly — without the M12 forwarding-guard, this would
  // fire the queue POST twice.
  await act(async () => {
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);
  });

  // Wait briefly so any second POST would have shown up.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });

  expect(state.queuePosts).toBe(1);

  // Resolve so the test cleans up properly.
  await act(async () => {
    state.resolvers[0]?.resolve();
    await new Promise((r) => setTimeout(r, 10));
  });
});

// BUG_AUDIT #070 — the forward overlay must have proper dialog semantics
// (role="dialog" + aria-modal="true" + labeled title) AND respond to
// the Escape key. Pre-fix it was visually a modal but assistive tech
// saw a plain div, and the only dismiss path was Click → Close button.
test("EmailClient forward modal: dialog semantics + Escape close (#070)", async () => {
  const { container } = render(
    <EmailClient emails={emails} threadMap={threadMap} defaultId="t1" />,
  );
  await act(async () => {
    fireEvent.keyDown(window, { key: "f" });
  });
  const modal = await waitFor(() => {
    const m = container.querySelector(
      '[data-testid="email-forward-modal"]',
    ) as HTMLElement | null;
    expect(m).toBeTruthy();
    return m!;
  });
  // Dialog semantics.
  expect(modal.getAttribute("role")).toBe("dialog");
  expect(modal.getAttribute("aria-modal")).toBe("true");
  const titleId = modal.getAttribute("aria-labelledby");
  expect(titleId).toBeTruthy();
  expect(document.getElementById(titleId!)?.textContent).toMatch(/forward/i);

  // Escape closes the modal.
  await act(async () => {
    fireEvent.keyDown(window, { key: "Escape" });
  });
  await waitFor(() => {
    expect(
      container.querySelector('[data-testid="email-forward-modal"]'),
    ).toBeNull();
  });
});
