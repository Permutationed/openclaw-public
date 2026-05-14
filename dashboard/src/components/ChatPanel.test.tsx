import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor, act } from "@testing-library/react";
import { ChatPanel } from "./ChatPanel";

interface MockState {
  responseAborts: number;
  inFlight: number;
}

function makeFetchMock(state: MockState): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith("/api/chat") && init?.method === "POST") {
      // Return a streaming SSE response that hangs forever (until aborted).
      state.inFlight += 1;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          // Push a single chunk so the loop enters; then never close.
          controller.enqueue(new TextEncoder().encode('data: {"token":"hi"}\n\n'));
          // Wait until aborted.
          init?.signal?.addEventListener("abort", () => {
            state.responseAborts += 1;
            controller.error(
              Object.assign(new Error("Aborted"), { name: "AbortError" }),
            );
          });
        },
      });
      return Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      );
    }
    if (url.startsWith("/api/chat/history")) {
      return Promise.resolve(
        new Response(JSON.stringify({ messages: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  }) as typeof fetch;
}

const originalFetch = globalThis.fetch;
let state: MockState;

beforeEach(() => {
  state = { responseAborts: 0, inFlight: 0 };
  globalThis.fetch = makeFetchMock(state);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("L2: ChatPanel — unmounting mid-stream does not crash with setState-on-unmounted warnings", async () => {
  const { container, unmount } = render(<ChatPanel />);
  // Type and send.
  const ta = container.querySelector(
    'textarea[name="chat-message"]',
  ) as HTMLTextAreaElement;
  expect(ta).toBeTruthy();
  await act(async () => {
    fireEvent.change(ta, { target: { value: "hi" } });
  });
  const buttons = Array.from(container.querySelectorAll("button"));
  const sendBtn = buttons.find(
    (b) => b.textContent?.toLowerCase().includes("send"),
  ) as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(sendBtn);
  });
  await waitFor(() => {
    expect(state.inFlight).toBeGreaterThan(0);
  });
  // Mid-stream unmount.
  let threw = false;
  try {
    await act(async () => {
      unmount();
      // Allow the abort + finally to run.
      await new Promise((r) => setTimeout(r, 30));
    });
  } catch {
    threw = true;
  }
  expect(threw).toBe(false);
  // The unmount cleanup should have aborted the stream.
  expect(state.responseAborts).toBeGreaterThanOrEqual(1);
});
