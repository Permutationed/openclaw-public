import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor, act } from "@testing-library/react";
import { ActionRunModal } from "./ActionRunModal";

interface MockState {
  outboundResolvers: Array<{ resolve: () => void; aborted: () => boolean }>;
  outboundCalls: number;
  claudeAborts: number;
}

function makeFetchMock(state: MockState): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/api/actions/outbound")) {
      state.outboundCalls += 1;
      let resolveFn!: () => void;
      const gate = new Promise<void>((res) => (resolveFn = res));
      const signal = init?.signal ?? null;
      state.outboundResolvers.push({
        resolve: resolveFn,
        aborted: () => signal?.aborted ?? false,
      });
      // Reject early on abort.
      if (signal) {
        if (signal.aborted) {
          return Promise.reject(
            Object.assign(new Error("Aborted"), { name: "AbortError" }),
          );
        }
        signal.addEventListener("abort", () => {
          resolveFn();
        });
      }
      return gate.then(() => {
        if (signal?.aborted) {
          return Promise.reject(
            Object.assign(new Error("Aborted"), { name: "AbortError" }),
          );
        }
        return new Response(JSON.stringify({ path: "/some/campaign" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
    }
    if (url.includes("/api/actions/claude")) {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          // Hang until aborted.
          init?.signal?.addEventListener("abort", () => {
            state.claudeAborts += 1;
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
    return Promise.resolve(new Response("not found", { status: 404 }));
  }) as typeof fetch;
}

const originalFetch = globalThis.fetch;
let state: MockState;

beforeEach(() => {
  state = { outboundResolvers: [], outboundCalls: 0, claudeAborts: 0 };
  globalThis.fetch = makeFetchMock(state);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("L3: ClaudeForm — closing the modal mid-stream aborts the in-flight claude SSE", async () => {
  const { container, rerender } = render(
    <ActionRunModal open onClose={() => {}} actionType="claude" />,
  );
  const prompt = container.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => {
    fireEvent.change(prompt, { target: { value: "hello claude" } });
  });
  const runBtn = Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent?.toLowerCase() === "run",
  ) as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(runBtn);
  });
  // Close the modal mid-run.
  let threw = false;
  try {
    await act(async () => {
      rerender(
        <ActionRunModal open={false} onClose={() => {}} actionType="claude" />,
      );
      // Let cleanup propagate.
      await new Promise((r) => setTimeout(r, 30));
    });
  } catch {
    threw = true;
  }
  expect(threw).toBe(false);
  expect(state.claudeAborts).toBeGreaterThanOrEqual(1);
});

test("L3: OutboundForm — closing the modal mid-submission aborts the request", async () => {
  const { container, rerender } = render(
    <ActionRunModal open onClose={() => {}} actionType="outbound" />,
  );
  // Find slug input by label proximity (first <input>).
  const slug = container.querySelector("input") as HTMLInputElement;
  await act(async () => {
    fireEvent.change(slug, { target: { value: "test-camp" } });
  });
  // Find Create button.
  const createBtn = Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent?.toLowerCase().includes("create"),
  ) as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(createBtn);
  });
  await waitFor(() => {
    expect(state.outboundCalls).toBe(1);
  });

  // Close the modal mid-flight.
  let threw = false;
  try {
    await act(async () => {
      rerender(
        <ActionRunModal open={false} onClose={() => {}} actionType="outbound" />,
      );
      await new Promise((r) => setTimeout(r, 30));
    });
  } catch {
    threw = true;
  }
  expect(threw).toBe(false);
  // The submission's signal should be aborted now.
  expect(state.outboundResolvers[0].aborted()).toBe(true);
});
