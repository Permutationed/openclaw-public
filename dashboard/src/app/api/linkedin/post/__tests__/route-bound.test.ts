// BUG_AUDIT #007: /api/linkedin/post must reject oversize bodies with
// 413 BEFORE buffering. Cap: 16KB (LinkedIn post hard limit is 3000
// chars; 16KB is generous headroom including any mediaUrls list).

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/linkedin-bot/post", () => ({
  postLinkedInUpdate: async () => ({ ok: true, postId: "p1", postedUrl: "https://x" }),
  validatePostInput: () => ({ ok: true }),
}));

mock.module("@/server/audit", () => ({
  appendEvent: () => null,
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/linkedin/post — BUG_AUDIT #007 body cap (16KB)", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("rejects body with Content-Length > 16KB cap with 413", async () => {
    const { POST } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/linkedin/post", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "application/json",
        "content-length": "999999999",
      },
      body: JSON.stringify({ text: "hello world" }),
    });
    const res = await POST(req, undefined as never);
    expect(res.status).toBe(413);
  });
});
