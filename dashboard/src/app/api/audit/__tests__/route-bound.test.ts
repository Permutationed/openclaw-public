// BUG_AUDIT #008: /api/audit POST must reject oversize bodies with
// 413 BEFORE buffering. Cap: 512KB (richer than other routes because
// audit events can carry larger meta blobs; the per-meta cap of
// 8KB still applies INSIDE this larger envelope).

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/server/audit", () => ({
  appendEvent: () => ({ ts: 0, kind: "x", what: "y", actor: "user" }),
  listEvents: () => [],
}));

mock.module("@/lib/env", () => ({
  env: {
    HOME: "/tmp/openclaw-audit-bound",
    PORT: 3000,
    LAMBDA_BASE_URL: "",
    LAMBDA_MODEL: "test",
  },
  getOpenclawToken: () => process.env.OPENCLAW_TOKEN ?? "",
  getLambdaApiKey: () => "test-lambda-key",
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/audit — BUG_AUDIT #008 body cap (512KB)", () => {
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

  test("rejects body with Content-Length > 512KB cap with 413", async () => {
    const { POST } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/audit", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "application/json",
        "content-length": "999999999",
      },
      body: JSON.stringify({ kind: "k", what: "w", actor: "user" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(413);
  });
});
