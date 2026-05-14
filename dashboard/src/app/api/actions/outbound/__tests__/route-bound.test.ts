// BUG_AUDIT #006: /api/actions/outbound must reject oversize bodies with
// 413 BEFORE buffering. Cap: 256KB (outbound campaign creates carry
// larger template/instructions payloads than other action routes).

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/env", () => ({
  env: {
    OPENCLAW_DIR: "/tmp/openclaw-outbound-bound-test",
    CAMPAIGNS_DIR: "/tmp/openclaw-outbound-bound-test/campaigns",
  },
}));

mock.module("@/lib/utils", () => ({
  slugify: (s: string) => s.toLowerCase().replace(/[^a-z0-9-]/g, ""),
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/actions/outbound — BUG_AUDIT #006 body cap (256KB)", () => {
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

  test("rejects body with Content-Length > 256KB cap with 413", async () => {
    const { POST } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/actions/outbound", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "application/json",
        "content-length": "999999999",
      },
      body: JSON.stringify({ slug: "x" }),
    });
    const res = await POST(req, undefined as never);
    expect(res.status).toBe(413);
  });
});
