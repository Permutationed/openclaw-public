// BUG_AUDIT #007: /api/linkedin/auto-withdraw-rules PUT must reject
// oversize bodies with 413 BEFORE buffering. Cap: 64KB (rule sets can
// list multiple match patterns + structured config — give them room).

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/linkedin-bot/auto-withdraw-rules", () => ({
  readRules: async () => ({ rules: [] }),
  validateRules: () => ({ ok: true }),
  writeRules: async () => ({ rules: [] }),
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/linkedin/auto-withdraw-rules — BUG_AUDIT #007 body cap (64KB)", () => {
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

  test("rejects body with Content-Length > 64KB cap with 413 (PUT)", async () => {
    const { PUT } = await import("../route");
    const req = new Request(
      "http://127.0.0.1:3000/api/linkedin/auto-withdraw-rules",
      {
        method: "PUT",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
          "content-type": "application/json",
          "content-length": "999999999",
        },
        body: JSON.stringify({ rules: [] }),
      },
    );
    const res = await PUT(req, undefined as never);
    expect(res.status).toBe(413);
  });
});
