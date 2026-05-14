// BUG_AUDIT #006: /api/actions/claude must reject oversize bodies with 413
// BEFORE buffering them into memory. The route caps inbound body at 64KB
// via boundedJsonBody — a Content-Length header above the cap must trip
// the preflight without ever reading body bytes.
//
// We don't drive the real subprocess; the auth + body-size guard runs
// before runClaude / runClaudeOnce, so mocking those out is sufficient.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/claude-spawn", () => ({
  runClaude: async function* () {
    /* never invoked in oversize-body test */
  },
  runClaudeOnce: async () => ({ stdout: "", stderr: "", code: 0 }),
}));

mock.module("@/lib/cwd-policy", () => ({
  ALLOWED_CWD_DESCRIPTION: "test",
  isAllowedCwd: () => true,
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/actions/claude — BUG_AUDIT #006 body cap (64KB)", () => {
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
    const req = new Request("http://127.0.0.1:3000/api/actions/claude", {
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
