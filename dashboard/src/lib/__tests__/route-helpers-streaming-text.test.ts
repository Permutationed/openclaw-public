import { test, expect, describe } from "bun:test";
import { boundedTextBody } from "../route-helpers";

/**
 * Regression coverage for BUG_AUDIT #009.
 *
 * The text/csv path in `/api/channels/[channel]/source/import`
 * previously did `await req.text()` BEFORE measuring bytes against
 * the cap. A chunked POST with a missing/lying `Content-Length`
 * would buffer the entire CSV (multiple MB) into memory before the
 * 413 check ran.
 *
 * Fix: `boundedTextBody` mirrors `boundedJsonBody`'s streaming reader
 * — running byte counter + reader.cancel at cap — but skips
 * JSON.parse and returns raw text.
 *
 * These tests exercise the streaming behavior directly:
 *   - A 1MB+ chunked body with NO Content-Length and a 64KB cap must
 *     resolve to 413, AND the producer-side byte counter must NOT
 *     observe the full body being pulled — proving early abort.
 *   - A small body under the cap must return `{ok:true, text:"hello"}`.
 */
describe("boundedTextBody — streaming cap (BUG_AUDIT #009)", () => {
  test("aborts read once cap is exceeded, does not buffer full body", async () => {
    const CHUNK = 32 * 1024; // 32 KB per chunk
    const TOTAL = 1 * 1024 * 1024 + 64 * 1024; // ~1.06 MB total
    const CAP = 64 * 1024; // 64 KB cap

    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (pulled >= TOTAL) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(CHUNK);
        chunk.fill(0x41); // ASCII 'A' — valid UTF-8, valid CSV text
        controller.enqueue(chunk);
        pulled += chunk.byteLength;
      },
    });

    const req = new Request("http://127.0.0.1/api/test", {
      method: "POST",
      headers: { "content-type": "text/csv" },
      body,
      // Required by undici when the body is a stream.
      // @ts-expect-error - duplex is a valid RequestInit option in Node fetch.
      duplex: "half",
    });

    const result = await boundedTextBody(req, CAP);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(413);
    }

    // Streaming bound: the producer must NOT see the full 1MB+ pulled.
    // Allow a small overshoot for the in-flight chunk that tipped us
    // past the cap. The OLD `await req.text()` impl pulls all of it
    // here; the NEW streaming impl stops near the cap.
    expect(pulled).toBeLessThan(256 * 1024);
  });

  test("small streamed body under the cap returns text", async () => {
    const payload = "hello";
    const encoded = new TextEncoder().encode(payload);

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded);
        controller.close();
      },
    });

    const req = new Request("http://127.0.0.1/api/test", {
      method: "POST",
      headers: { "content-type": "text/csv" },
      body,
      // @ts-expect-error - duplex is a valid RequestInit option in Node fetch.
      duplex: "half",
    });

    const result = await boundedTextBody(req, 64 * 1024);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toBe("hello");
    }
  });

  test("rejects up-front when Content-Length exceeds cap (no body read)", async () => {
    const req = new Request("http://127.0.0.1/api/test", {
      method: "POST",
      headers: {
        "content-type": "text/csv",
        "content-length": "999999999",
      },
      body: "ignored",
    });
    const result = await boundedTextBody(req, 64 * 1024);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(413);
    }
  });
});
