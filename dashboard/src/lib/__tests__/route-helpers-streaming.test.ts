import { test, expect, describe } from "bun:test";
import { boundedJsonBody } from "../route-helpers";

/**
 * Regression coverage for BUG_AUDIT #005.
 *
 * Pre-fix `boundedJsonBody` did `await req.text()` BEFORE measuring
 * bytes against the cap. A chunked POST with a missing or lying
 * `Content-Length` would buffer the entire body (potentially many GB)
 * into memory before the 413 check ran.
 *
 * The fix streams `req.body.getReader()` with a running byte counter
 * and cancels the stream as soon as the cap is exceeded. These tests
 * exercise the streaming behavior directly:
 *
 *   - A 5MB chunked body with NO Content-Length and a 64KB cap must
 *     resolve to 413, AND the producer-side byte counter must NOT
 *     observe the full body being pulled — proving the read aborted
 *     early.
 *   - A small body under the cap must still parse correctly.
 */
describe("boundedJsonBody — streaming cap (BUG_AUDIT #005)", () => {
  test("aborts read once cap is exceeded, does not buffer the full body", async () => {
    const CHUNK = 32 * 1024; // 32 KB per chunk
    const TOTAL = 5 * 1024 * 1024; // 5 MB total
    const CAP = 64 * 1024; // 64 KB cap

    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (pulled >= TOTAL) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(CHUNK);
        chunk.fill(0x20); // ASCII space — valid UTF-8
        controller.enqueue(chunk);
        pulled += chunk.byteLength;
      },
    });

    const req = new Request("http://127.0.0.1/api/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      // Required by undici when the body is a stream.
      // @ts-expect-error - duplex is a valid RequestInit option in Node fetch.
      duplex: "half",
    });

    const result = await boundedJsonBody(req, CAP);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(413);
    }

    // Streaming bound: the producer must NOT see the full 5MB pulled.
    // Allow a small overshoot for the in-flight chunk that tipped us
    // past the cap. The OLD `await req.text()` impl pulls all 5MB
    // here; the NEW streaming impl stops near the cap.
    expect(pulled).toBeLessThan(256 * 1024);
  });

  test("small streamed body under the cap still parses correctly", async () => {
    const payload = JSON.stringify({ hello: "world" });
    const encoded = new TextEncoder().encode(payload);

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded);
        controller.close();
      },
    });

    const req = new Request("http://127.0.0.1/api/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      // @ts-expect-error - duplex is a valid RequestInit option in Node fetch.
      duplex: "half",
    });

    const result = await boundedJsonBody<{ hello: string }>(req, 64 * 1024);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.body).toEqual({ hello: "world" });
    }
  });
});
