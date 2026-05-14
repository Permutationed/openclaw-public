// BUG_AUDIT #008: /api/leads/act must reject oversize bodies with 413
// BEFORE buffering — the route opens sqlite + can drive Outlook.
// Cap: 16KB (body carries leadId + action + optional draftOverride;
// 16KB leaves room for an edited reply body).

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/lib/leads/db", () => ({
  openLeadsDb: () => ({
    close: () => {},
    getLeadById: () => null,
    updateLeadAction: () => {},
    transitionLeadAction: () => 1,
  }),
}));

mock.module("@/lib/channels/email", () => ({
  sendViaOutlook: async () => ({ ok: true, messageId: "m" }),
  saveDraftViaOutlook: async () => ({ ok: true, messageId: "m" }),
  validateOutlookEmailInput: () => ({ ok: true, value: {} }),
}));

mock.module("@/server/audit", () => ({
  appendEvent: () => null,
}));

mock.module("@/lib/env", () => ({
  env: {
    HOME: "/tmp/openclaw-leadsact-bound",
    PORT: 3000,
    LAMBDA_BASE_URL: "",
    LAMBDA_MODEL: "test",
  },
  getOpenclawToken: () => process.env.OPENCLAW_TOKEN ?? "",
  getLambdaApiKey: () => "test-lambda-key",
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/leads/act — BUG_AUDIT #008 body cap (16KB)", () => {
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
    const req = new Request("http://127.0.0.1:3000/api/leads/act", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "application/json",
        "content-length": "999999999",
      },
      body: JSON.stringify({ leadId: "abc", action: "discard" }),
    });
    const res = await POST(req, undefined as never);
    expect(res.status).toBe(413);
  });
});
