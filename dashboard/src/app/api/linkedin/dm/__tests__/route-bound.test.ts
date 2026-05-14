// BUG_AUDIT #007: /api/linkedin/dm must reject oversize bodies with 413
// BEFORE buffering — Playwright drives a real browser session, an OOM
// here takes the whole sender down. Cap: 16KB (LinkedIn DM hard limit
// is 8000 chars; 16KB is generous headroom).

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/linkedin-bot/dm", () => ({
  sendLinkedInDm: async () => ({ ok: true, sentAt: new Date().toISOString() }),
  validateDmInput: () => ({ ok: true }),
}));

mock.module("@/server/audit", () => ({
  appendEvent: () => null,
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/linkedin/dm — BUG_AUDIT #007 body cap (16KB)", () => {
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
    const req = new Request("http://127.0.0.1:3000/api/linkedin/dm", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "application/json",
        "content-length": "999999999",
      },
      body: JSON.stringify({ profileUrl: "https://linkedin.com/in/x", text: "hi" }),
    });
    const res = await POST(req, undefined as never);
    expect(res.status).toBe(413);
  });
});
