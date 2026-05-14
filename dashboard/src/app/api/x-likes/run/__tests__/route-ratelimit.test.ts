// BUG_AUDIT #012: /api/x-likes/run must be rate-limited so a
// double-click or runaway loop can't fan out to overlapping Playwright
// scrapes and H100 generation calls. 2 invocations / 60s per principal.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/lib/x-likes/flows", () => ({
  pollAndImportLikes: async () => ({ ok: true, data: { imported: 0, scraped: 0 } }),
  generateAndAppendDrafts: async () => ({ ok: true, data: { kept: 0 } }),
}));

mock.module("@/lib/x-likes/h100-client", () => ({
  clampN: (n: number) => n,
}));

import { __resetRateLimitForTests } from "@/lib/rate-limit";

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

function makeReq(body: unknown): Request {
  return new Request("http://127.0.0.1:3000/api/x-likes/run", {
    method: "POST",
    headers: {
      origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
      authorization: "Bearer test-token-for-route-tests-12345",
    },
    body: JSON.stringify(body),
  });
}

describe("API /api/x-likes/run — BUG_AUDIT #012 rate limit", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    __resetRateLimitForTests();
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("third invocation within 60s returns 429", async () => {
    const { POST } = await import("../route");
    const res1 = await POST(makeReq({ action: "scrape" }));
    expect(res1.status).toBe(200);
    const res2 = await POST(makeReq({ action: "scrape" }));
    expect(res2.status).toBe(200);
    const res3 = await POST(makeReq({ action: "scrape" }));
    expect(res3.status).toBe(429);
    const body = (await res3.json()) as { error: string; retryAfterSec: number };
    expect(body.error).toContain("rate limit");
    expect(body.retryAfterSec).toBeGreaterThan(0);
  });
});
