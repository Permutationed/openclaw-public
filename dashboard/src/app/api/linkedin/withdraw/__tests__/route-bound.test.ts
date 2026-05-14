// BUG_AUDIT #007: /api/linkedin/withdraw must reject oversize bodies
// with 413 BEFORE buffering. Cap: 16KB (slug + profileUrl + reason are
// all tiny strings).

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/linkedin-bot/connect-pw", () => ({
  withdrawConnect: async () => ({ ok: true, found: true }),
}));

mock.module("@/lib/linkedin-bot/acceptance", () => ({
  setWithdrawn: async () => ({ changed: true }),
  readAcceptanceState: async () => ({ perTarget: {} }),
  canonicalizeProfileUrl: (s: string) => s,
}));

mock.module("@/lib/linkedin-bot/linkedin-selectors", () => ({
  isLinkedInProfileUrl: () => true,
}));

mock.module("@/lib/linkedin-bot/cooldown", () => ({
  evaluateCooldown: async () => ({ active: false }),
}));

mock.module("@/server/audit", () => ({
  appendEvent: () => null,
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/linkedin/withdraw — BUG_AUDIT #007 body cap (16KB)", () => {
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
    const req = new Request("http://127.0.0.1:3000/api/linkedin/withdraw", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "application/json",
        "content-length": "999999999",
      },
      body: JSON.stringify({
        slug: "demo",
        profileUrl: "https://www.linkedin.com/in/x",
      }),
    });
    const res = await POST(req, undefined as never);
    expect(res.status).toBe(413);
  });
});
