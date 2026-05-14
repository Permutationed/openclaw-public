// BUG_AUDIT #008: /api/reconciliation/settings POST must reject
// oversize bodies with 413 BEFORE buffering. Cap: 64KB.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const _tmpDir = mkdtempSync(join(tmpdir(), "reconciliation-settings-bound-"));
process.env.RECONCILIATION_SETTINGS_PATH = join(_tmpDir, "reconciliation.json");

mock.module("@/lib/reconciliation/settings", () => ({
  readSettings: async () => ({}),
  writeSettings: async () => {},
}));

mock.module("@/lib/env", () => ({
  env: {
    HOME: "/tmp/openclaw-reconciliation-bound",
    PORT: 3000,
    LAMBDA_BASE_URL: "",
    LAMBDA_MODEL: "test",
  },
  getOpenclawToken: () => process.env.OPENCLAW_TOKEN ?? "",
  getLambdaApiKey: () => "test-lambda-key",
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/reconciliation/settings — BUG_AUDIT #008 body cap (64KB)", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
    try { rmSync(_tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  test("rejects body with Content-Length > 64KB cap with 413", async () => {
    const { POST } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/reconciliation/settings", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "application/json",
        "content-length": "999999999",
      },
      body: JSON.stringify({ cycleIntervalMinutes: 60 }),
    });
    const res = await POST(req, undefined as never);
    expect(res.status).toBe(413);
  });
});
