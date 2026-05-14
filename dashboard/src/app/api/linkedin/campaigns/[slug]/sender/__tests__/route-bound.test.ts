// BUG_AUDIT #007: /api/linkedin/campaigns/[slug]/sender POST must
// reject oversize bodies with 413 BEFORE buffering. Cap: 64KB (the
// body carries pace knobs + quietHoursLocal — small, but allow some
// headroom for future structured options).

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/linkedin-bot/runner", () => ({
  getStatus: () => ({
    slug: "demo",
    state: "idle",
    perDay: 0,
    jitterMinutes: 0,
    quietHoursLocal: "22-7",
    dryRun: false,
    connectOnly: true,
    paceMode: "burst",
    burstTotal: 0,
    burstWindowMinutes: 0,
    startedAt: null,
    lastTickAt: null,
    nextTickAt: null,
    sentInRun: 0,
    errorsInRun: 0,
    lastError: null,
    lastResult: null,
    cooldownUntil: null,
    cooldownReason: null,
  }),
  stopDrip: () => ({ state: "idle" }),
}));

mock.module("@/lib/linkedin-bot/sender-state", () => ({
  isProcessAlive: () => false,
  readSenderLockPid: () => null,
  readSenderStatus: async () => null,
  writeSenderStatus: async () => {},
}));

mock.module("@/lib/linkedin-bot/cooldown", () => ({
  evaluateCooldown: async () => ({ active: false }),
}));

mock.module("@/lib/campaigns/targets", () => ({
  readTargets: async () => ({ rows: [] }),
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/linkedin/campaigns/[slug]/sender — BUG_AUDIT #007 body cap (64KB)", () => {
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
    const req = new Request(
      "http://127.0.0.1:3000/api/linkedin/campaigns/demo/sender",
      {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
          "content-type": "application/json",
          "content-length": "999999999",
        },
        body: JSON.stringify({ action: "start", confirmed: true }),
      },
    );
    const ctx = { params: Promise.resolve({ slug: "demo" }) };
    const res = await POST(req, ctx as never);
    expect(res.status).toBe(413);
  });
});
