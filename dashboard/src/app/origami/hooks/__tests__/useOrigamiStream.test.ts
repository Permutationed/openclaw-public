import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useOrigamiStream } from "../useOrigamiStream";

const originalFetch = globalThis.fetch;

beforeEach(() => {
  // Reset between tests; individual tests override this with their own
  // streamed Response.
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function streamedResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("M1 — useOrigamiStream finalizes a tail 'done' frame with no trailing blank line", async () => {
  globalThis.fetch = mock(async () =>
    streamedResponse([
      'data: {"type":"plan","runId":"run_1","prompt":"x","targetCount":1,"shardCount":1,"shards":[]}\n\n',
      // Intentionally NO trailing blank line — the stream closes mid-frame.
      'data: {"type":"done","runId":"run_1","durationMs":42,"verifiedCount":0,"quarantinedCount":0,"totalCostUsd":0}\n',
    ]),
  ) as unknown as typeof fetch;

  const { result } = renderHook(() => useOrigamiStream());

  await act(async () => {
    await result.current.start({ prompt: "x", targetCount: 1, shardCount: 1 });
  });

  await waitFor(() => {
    expect(result.current.state.status).toBe("done");
  });
  expect(result.current.state.errors).toEqual([]);
  expect(result.current.state.runId).toBe("run_1");
  expect(result.current.state.durationMs).toBe(42);
});

test("M1 — useOrigamiStream handles CRLF line endings", async () => {
  globalThis.fetch = mock(async () =>
    streamedResponse([
      'data: {"type":"plan","runId":"run_2","prompt":"x","targetCount":1,"shardCount":1,"shards":[]}\r\n\r\n',
      'data: {"type":"done","runId":"run_2","durationMs":17,"verifiedCount":0,"quarantinedCount":0,"totalCostUsd":0}\r\n\r\n',
    ]),
  ) as unknown as typeof fetch;

  const { result } = renderHook(() => useOrigamiStream());
  await act(async () => {
    await result.current.start({ prompt: "x", targetCount: 1, shardCount: 1 });
  });

  await waitFor(() => {
    expect(result.current.state.status).toBe("done");
  });
  expect(result.current.state.errors).toEqual([]);
  expect(result.current.state.runId).toBe("run_2");
});

test("M1 — useOrigamiStream still flags missing 'done' as error", async () => {
  globalThis.fetch = mock(async () =>
    streamedResponse([
      'data: {"type":"plan","runId":"run_3","prompt":"x","targetCount":1,"shardCount":1,"shards":[]}\n\n',
    ]),
  ) as unknown as typeof fetch;

  const { result } = renderHook(() => useOrigamiStream());
  await act(async () => {
    await result.current.start({ prompt: "x", targetCount: 1, shardCount: 1 });
  });

  await waitFor(() => {
    expect(result.current.state.status).toBe("error");
  });
  expect(result.current.state.errors).toContain("stream ended without done event");
});
