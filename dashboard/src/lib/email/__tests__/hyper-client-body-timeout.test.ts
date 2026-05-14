import { describe, test, expect } from "bun:test";
import { askHyper } from "../hyper-client";

/**
 * BUG_AUDIT #076: body-read timeout — a slow-trickling response must be
 * aborted even after headers arrive. Previously the AbortController timer
 * was cleared when headers arrived, leaving body reads without a deadline.
 */
describe("hyper-client body-read timeout (BUG_AUDIT #076)", () => {
  test("body-read timeout aborts a slow trickling response", async () => {
    const slowFetch = async () => {
      const stream = new ReadableStream({ pull() { /* never enqueue */ } });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    process.env.HYPER_API_KEY = "test-key-for-body-timeout";
    try {
      await expect(
        askHyper("test question", {
          fetch: slowFetch as never,
          bodyTimeoutMs: 50,
        }),
      ).rejects.toThrow(/timed?\s*out|timeout/i);
    } finally {
      delete process.env.HYPER_API_KEY;
    }
  });
});
