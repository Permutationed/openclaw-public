import { test, expect, describe, mock } from "bun:test";
import {
  respondError,
  boundedJsonBody,
  fetchWithTimeout,
} from "../route-helpers";

describe("respondError", () => {
  test("returns NextResponse with status and JSON error body", async () => {
    const r = respondError(404, "not found");
    expect(r.status).toBe(404);
    const body = await r.json();
    expect(body).toEqual({ error: "not found" });
  });

  test("does not leak `internal` into response body", async () => {
    const internal = new Error("/Users/test/secret/path");
    const r = respondError(500, "server error", internal);
    const body = await r.json();
    expect(body).toEqual({ error: "server error" });
    // internal value must not have leaked anywhere into the public payload
    expect(JSON.stringify(body)).not.toContain("/Users/test");
  });

  test("survives unstringifiable internal", () => {
    // self-referential object — not JSON-serializable
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(() => respondError(500, "oops", cyclic)).not.toThrow();
  });
});

describe("boundedJsonBody", () => {
  function makeReq(body: string, headers: Record<string, string> = {}): Request {
    const allHeaders: Record<string, string> = {
      "content-type": "application/json",
      ...headers,
    };
    return new Request("http://127.0.0.1/api/test", {
      method: "POST",
      headers: allHeaders,
      body,
    });
  }

  test("accepts well-formed JSON within cap", async () => {
    const r = await boundedJsonBody(makeReq(JSON.stringify({ a: 1 })), 1024);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.body).toEqual({ a: 1 });
  });

  test("rejects oversized Content-Length up front (413)", async () => {
    const r = await boundedJsonBody(
      makeReq(JSON.stringify({ a: 1 }), { "content-length": "5000" }),
      1024,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe(413);
      expect(r.error).toMatch(/too large/);
    }
  });

  test("rejects invalid Content-Length (400)", async () => {
    const r = await boundedJsonBody(
      makeReq(JSON.stringify({ a: 1 }), { "content-length": "not-a-number" }),
      1024,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(400);
  });

  test("rejects body whose actual byte length exceeds cap (lying CL header)", async () => {
    // Body is 200 bytes; CL header missing or smaller — stream guard catches it.
    const big = "x".repeat(200);
    const body = JSON.stringify({ s: big });
    const req = new Request("http://127.0.0.1/api/test", {
      method: "POST",
      // no content-length set — Bun synthesizes from body, but the test
      // exercises the post-read check path.
      body,
    });
    const r = await boundedJsonBody(req, 50);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(413);
  });

  test("rejects invalid JSON (400)", async () => {
    const r = await boundedJsonBody(makeReq("not json"), 1024);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe(400);
      expect(r.error).toMatch(/invalid JSON/);
    }
  });

  test("rejects body that fails validate() (400)", async () => {
    const isValid = (x: unknown): x is { foo: string } =>
      typeof x === "object" && x !== null && typeof (x as { foo?: unknown }).foo === "string";
    const r = await boundedJsonBody(
      makeReq(JSON.stringify({ bar: 1 })),
      1024,
      isValid,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(400);
  });

  test("accepts body that passes validate()", async () => {
    const isValid = (x: unknown): x is { foo: string } =>
      typeof x === "object" && x !== null && typeof (x as { foo?: unknown }).foo === "string";
    const r = await boundedJsonBody(
      makeReq(JSON.stringify({ foo: "hi" })),
      1024,
      isValid,
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.body.foo).toBe("hi");
  });

  test("counts UTF-8 bytes, not characters (multi-byte payload)", async () => {
    // each "𝕏" is 4 bytes in UTF-8; 20 chars = 80 bytes
    const payload = JSON.stringify({ x: "𝕏".repeat(20) });
    const r = await boundedJsonBody(makeReq(payload), 50);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(413);
  });

  test("returns 500 for invalid maxBytes input", async () => {
    const r = await boundedJsonBody(makeReq("{}"), -1);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(500);
  });
});

describe("fetchWithTimeout", () => {
  test("forwards normal fetch responses", async () => {
    const orig = global.fetch;
    global.fetch = mock(async () => new Response("hello", { status: 200 })) as unknown as typeof fetch;
    try {
      const r = await fetchWithTimeout("http://x", undefined, 1000);
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("hello");
    } finally {
      global.fetch = orig;
    }
  });

  test("aborts when timeout fires before fetch completes", async () => {
    const orig = global.fetch;
    global.fetch = mock(async (_url, init) => {
      // Long-running fetch that obeys the abort signal.
      const signal = (init as RequestInit | undefined)?.signal;
      return await new Promise<Response>((_, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }) as unknown as typeof fetch;
    try {
      await expect(
        fetchWithTimeout("http://x", undefined, 30),
      ).rejects.toThrow();
    } finally {
      global.fetch = orig;
    }
  });

  test("throws on invalid timeoutMs", async () => {
    await expect(
      fetchWithTimeout("http://x", undefined, 0),
    ).rejects.toThrow(/invalid timeoutMs/);
    await expect(
      fetchWithTimeout("http://x", undefined, NaN),
    ).rejects.toThrow(/invalid timeoutMs/);
  });

  test("respects pre-existing aborted signal in init", async () => {
    const orig = global.fetch;
    let calledWith: RequestInit | undefined;
    global.fetch = mock(async (_url, init) => {
      calledWith = init as RequestInit;
      // Simulate fetch obeying the aborted signal immediately
      const sig = (init as RequestInit | undefined)?.signal;
      if (sig?.aborted) throw new Error("aborted");
      return new Response("ok");
    }) as unknown as typeof fetch;
    try {
      const ac = new AbortController();
      ac.abort(new Error("client gone"));
      await expect(
        fetchWithTimeout("http://x", { signal: ac.signal }, 1000),
      ).rejects.toThrow();
      expect(calledWith?.signal?.aborted).toBe(true);
    } finally {
      global.fetch = orig;
    }
  });
});
