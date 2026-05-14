// BUG_AUDIT #008: /api/email/drafts/push must reject oversize bodies
// with 413 BEFORE buffering. Cap: 16KB (the body carries `targetInbox`
// and `limit` only — both tiny scalars).

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/lib/leads/db", () => ({
  openLeadsDb: () => ({ close: () => {} }),
}));

mock.module("@/lib/leads/draft-pusher", () => ({
  pushPendingDraftsToOutlook: async () => ({
    attempted: 0,
    pushed: 0,
    failed: 0,
    skipped: 0,
    errors: [],
    skips: [],
    durationMs: 0,
  }),
}));

mock.module("@/lib/leads/db-path", () => ({
  resolveLeadsDbPath: () => "/tmp/openclaw-drafts-push-bound/leads.sqlite",
}));

mock.module("@/lib/env", () => ({
  env: {
    HOME: "/tmp/openclaw-drafts-push-bound",
    PORT: 3000,
    LAMBDA_BASE_URL: "",
    LAMBDA_MODEL: "test",
  },
  getOpenclawToken: () => process.env.OPENCLAW_TOKEN ?? "",
  getLambdaApiKey: () => "test-lambda-key",
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/email/drafts/push — BUG_AUDIT #008 body cap (16KB)", () => {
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
    const req = new Request("http://127.0.0.1:3000/api/email/drafts/push", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "application/json",
        "content-length": "999999999",
      },
      body: JSON.stringify({ targetInbox: "x@y.com" }),
    });
    const res = await POST(req, undefined as never);
    expect(res.status).toBe(413);
  });
});
