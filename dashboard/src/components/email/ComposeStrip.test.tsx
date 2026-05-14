import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor, act } from "@testing-library/react";
import { ComposeStrip } from "./ComposeStrip";

interface MockState {
  draftResolvers: Array<{
    threadId: string | undefined;
    resolve: (body: string) => void;
  }>;
}

function makeFetchMock(state: MockState): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/api/channels/email/draft")) {
      const body = JSON.parse(init?.body as string) as {
        threadId?: string;
        threadText: string;
      };
      let resolveFn!: (body: string) => void;
      const gate = new Promise<string>((res) => (resolveFn = res));
      state.draftResolvers.push({ threadId: body.threadId, resolve: resolveFn });
      const draftBody = await gate;
      return new Response(JSON.stringify({ body: draftBody }), {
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
  state = { draftResolvers: [] };
  globalThis.fetch = makeFetchMock(state);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("M11: ComposeStrip — AI draft for thread A is discarded if thread switches to B before response lands", async () => {
  const { container, rerender } = render(
    <ComposeStrip
      enableAiDraft
      threadContext={{ id: "thread-A", text: "Subject: A\n\nHello A" }}
    />,
  );
  // Trigger AI draft for thread A.
  const aiBtn = container.querySelector(
    '[data-testid="ai-draft-button"]',
  ) as HTMLButtonElement;
  expect(aiBtn).toBeTruthy();
  await act(async () => {
    fireEvent.click(aiBtn);
  });
  await waitFor(() => {
    expect(state.draftResolvers.length).toBe(1);
  });

  // Switch the thread context to B BEFORE the draft response arrives.
  rerender(
    <ComposeStrip
      enableAiDraft
      threadContext={{ id: "thread-B", text: "Subject: B\n\nHello B" }}
    />,
  );

  // Now resolve the in-flight draft (it was for thread A).
  await act(async () => {
    state.draftResolvers[0].resolve("DRAFT FOR THREAD A");
    await new Promise((r) => setTimeout(r, 30));
  });

  // The textarea should NOT contain the discarded thread-A draft —
  // composing on thread B should leave the body empty.
  const ta = container.querySelector("textarea") as HTMLTextAreaElement;
  expect(ta.value).not.toContain("DRAFT FOR THREAD A");
});

test("M11: ComposeStrip — AI draft for the same thread does land in the textarea", async () => {
  const { container } = render(
    <ComposeStrip
      enableAiDraft
      threadContext={{ id: "thread-A", text: "Subject: A\n\nHello A" }}
    />,
  );
  const aiBtn = container.querySelector(
    '[data-testid="ai-draft-button"]',
  ) as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(aiBtn);
  });
  await waitFor(() => {
    expect(state.draftResolvers.length).toBe(1);
  });

  // Resolve while still on thread A — draft should land.
  await act(async () => {
    state.draftResolvers[0].resolve("DRAFT FOR THREAD A");
    await new Promise((r) => setTimeout(r, 30));
  });

  await waitFor(() => {
    const ta = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(ta.value).toContain("DRAFT FOR THREAD A");
  });
});

// BUG_AUDIT #071 — Save draft and Schedule send used to render as
// enabled buttons with no handlers. Operators clicked and nothing
// happened. Render them disabled, removed from tab order, and surfaced
// the unavailability via a title attribute.
test("ComposeStrip Save draft / Schedule send are disabled and out of tab order (#071)", () => {
  const { container } = render(<ComposeStrip />);
  const save = container.querySelector(
    '[data-testid="compose-save-draft"]',
  ) as HTMLButtonElement | null;
  const schedule = container.querySelector(
    '[data-testid="compose-schedule-send"]',
  ) as HTMLButtonElement | null;
  expect(save).not.toBeNull();
  expect(schedule).not.toBeNull();
  expect(save!.disabled).toBe(true);
  expect(schedule!.disabled).toBe(true);
  expect(save!.getAttribute("tabindex")).toBe("-1");
  expect(schedule!.getAttribute("tabindex")).toBe("-1");
  expect(save!.getAttribute("title")?.toLowerCase()).toContain("coming soon");
  expect(schedule!.getAttribute("title")?.toLowerCase()).toContain(
    "coming soon",
  );
});
