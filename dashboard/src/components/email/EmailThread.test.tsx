import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor, act } from "@testing-library/react";
import { EmailThread, type EmailThreadData } from "./EmailThread";

interface MockState {
  queueResolvers: Array<{
    body: { to: string[]; subject: string; body: string };
    resolve: (messageId: string) => void;
  }>;
}

function makeFetchMock(state: MockState): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/api/channels/email/queue")) {
      const body = JSON.parse(init?.body as string) as {
        to: string[];
        subject: string;
        body: string;
      };
      let resolveFn!: (id: string) => void;
      const gate = new Promise<string>((res) => (resolveFn = res));
      state.queueResolvers.push({ body, resolve: resolveFn });
      const messageId = await gate;
      return new Response(JSON.stringify({ messageId }), {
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
  state = { queueResolvers: [] };
  globalThis.fetch = makeFetchMock(state);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function makeThread(id: string): EmailThreadData {
  return {
    id,
    subject: `Subject ${id}`,
    participants: "alice@example.com, you",
    replyTo: ["alice@example.com"],
    messageCount: 1,
    startedAt: "2026-05-04",
    messages: [
      {
        id: "m1",
        from: "alice@example.com",
        meta: "today",
        body: `Body of ${id}`,
      } as never, // EmailMessageData has additional fields not relevant here
    ],
  };
}

test("M11: EmailThread — send-status from a previous thread does not appear under the newly selected thread", async () => {
  const { container, rerender } = render(
    <EmailThread thread={makeThread("A")} />,
  );

  // Send a reply on thread A.
  const ta = container.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => {
    fireEvent.change(ta, { target: { value: "reply for A" } });
  });
  // Find the primary "Send via Outlook" button.
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const sendBtn = buttons.find((b) =>
    /send via outlook/i.test(b.textContent ?? ""),
  )!;
  expect(sendBtn).toBeTruthy();
  await act(async () => {
    fireEvent.click(sendBtn);
  });
  await waitFor(() => {
    expect(state.queueResolvers.length).toBe(1);
  });

  // Switch to thread B BEFORE the queue response lands.
  rerender(<EmailThread thread={makeThread("B")} />);

  // Now resolve the in-flight queue request that was for thread A.
  await act(async () => {
    state.queueResolvers[0].resolve("msg-A-123");
    await new Promise((r) => setTimeout(r, 30));
  });

  // Expect: the "Sent via Outlook · msg-A-123" status banner should NOT
  // appear under thread B (it would be misleading).
  expect(container.textContent ?? "").not.toContain("msg-A-123");
});

// BUG_AUDIT #017 — synchronous re-entry guard. A fast double-click on
// "Send via Outlook" used to fire two POSTs because `sending` state
// didn't repaint the disabled prop before the second click.
test("EmailThread blocks double-submit when send button is clicked twice rapidly (#017)", async () => {
  const { container } = render(<EmailThread thread={makeThread("A")} />);
  const ta = container.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => {
    fireEvent.change(ta, { target: { value: "double click test" } });
  });
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const sendBtn = buttons.find((b) =>
    /send via outlook/i.test(b.textContent ?? ""),
  )!;
  expect(sendBtn).toBeTruthy();

  // Two clicks in the same tick. Without the sendingRef guard the second
  // click sees `sending=false` still in props (state hasn't repainted)
  // and fires a second POST.
  await act(async () => {
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);
  });
  await waitFor(() => {
    expect(state.queueResolvers.length).toBe(1);
  });
  // Only one POST should be in flight even though two clicks landed.
  expect(state.queueResolvers.length).toBe(1);
});
