// BUG_AUDIT #008: /api/email/draft-maker must reject oversize bodies
// with 413 BEFORE buffering — the route opens a sqlite handle and
// invokes Bedrock; oversize bodies must fail at the door. Cap: 64KB
// (prompts are human-authored even when verbose).

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/lib/email/draft-maker", () => ({
  makeDraft: async () => ({ to: "x@y", subject: "s", body: "b", fromAccount: "f@y", citations: [] }),
  DraftAlreadyHandledError: class extends Error {},
}));

mock.module("@/lib/email/ai-draft", () => ({
  DailyCapExceededError: class extends Error {},
}));

mock.module("@/lib/leads/db", () => ({
  openLeadsDb: () => ({ close: () => {} }),
}));

mock.module("@/server/audit", () => ({
  appendEvent: () => null,
}));

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/env", () => ({
  env: { HOME: "/tmp/openclaw-draftmaker-bound", LAMBDA_BASE_URL: "http://lambda.test" },
  getLambdaApiKey: () => "test-lambda-key",
  getOpenclawToken: () => process.env.OPENCLAW_TOKEN ?? "",
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/email/draft-maker — BUG_AUDIT #008 body cap (64KB)", () => {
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
    const req = new Request("http://127.0.0.1:3000/api/email/draft-maker", {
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
