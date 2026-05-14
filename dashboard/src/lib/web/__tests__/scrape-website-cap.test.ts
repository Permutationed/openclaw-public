import { describe, test, expect } from "bun:test";
import { scrapeCompanyWebsite } from "@/lib/web/scrape-website";

/**
 * BUG_AUDIT #077: response over capBytes must be rejected mid-stream, BEFORE
 * all bytes are buffered. Previously arrayBuffer() was called first and the
 * cap check happened after full buffering.
 */
describe("scrape-website stream cap (BUG_AUDIT #077)", () => {
  test("response over capBytes rejects mid-stream", async () => {
    let chunks = 0;
    const stream = new ReadableStream({
      pull(c) {
        chunks++;
        if (chunks > 3) c.close();
        else c.enqueue(new Uint8Array(500_000));
      },
    });
    const fakeFetch = async () =>
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/html" },
      });

    await expect(
      scrapeCompanyWebsite("example.com", {
        fetcher: fakeFetch as never,
        capBytes: 1_000_000,
      }),
    ).rejects.toThrow(/too large/i);
  });

  test("response under capBytes completes normally", async () => {
    const fakeFetch = async () =>
      new Response("<html><body>Hello world</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });

    const result = await scrapeCompanyWebsite("example.com", {
      fetcher: fakeFetch as never,
      capBytes: 1_000_000,
    });
    expect(result.ok).toBe(true);
  });
});
