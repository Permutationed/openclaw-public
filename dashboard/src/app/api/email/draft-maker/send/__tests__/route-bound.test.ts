// BUG_AUDIT #008: /api/email/draft-maker/send must reject oversize
// bodies with 413 BEFORE buffering — the route invokes Outlook
// AppleScript / persists to scheduled JSONL; oversize bodies must
// fail at the door. Cap: 64KB.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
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
    HOME: "/tmp/openclaw-draftmaker-send-bound",
    PORT: 3000,
    LAMBDA_BASE_URL: "",
    LAMBDA_MODEL: "Qwen/Qwen2.5-72B-Instruct-AWQ",
  },
  getOpenclawToken: () => process.env.OPENCLAW_TOKEN ?? "",
  getLambdaApiKey: () => "test-lambda-key",
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/email/draft-maker/send — BUG_AUDIT #008 body cap (64KB)", () => {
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
    const req = new Request("http://127.0.0.1:3000/api/email/draft-maker/send", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "application/json",
        "content-length": "999999999",
      },
      body: JSON.stringify({
        to: "x@y.com",
        subject: "hi",
        body: "b",
        fromAccount: "f@y.com",
        sendMode: { kind: "now" },
      }),
    });
    const res = await POST(req, undefined as never);
    expect(res.status).toBe(413);
  });
});
