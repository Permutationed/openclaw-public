// BUG_AUDIT #006: /api/actions/codex must reject oversize bodies with 413
// BEFORE buffering them. The route caps inbound body at 64KB via
// boundedJsonBody — Content-Length above cap trips the preflight.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/codex-puppet", () => ({
  puppetCodex: async () => ({ ok: true }),
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/actions/codex — BUG_AUDIT #006 body cap (64KB)", () => {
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

  test("rejects body with Content-Length > 64KB cap with 413", async () => {
    const { POST } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/actions/codex", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "application/json",
        "content-length": "999999999",
      },
      body: JSON.stringify({ prompt: "hi" }),
    });
    const res = await POST(req, undefined as never);
    expect(res.status).toBe(413);
  });
});
