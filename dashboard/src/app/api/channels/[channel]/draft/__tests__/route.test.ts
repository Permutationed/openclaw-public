// Set env BEFORE any imports — `@/lib/env` snapshots process.env at module
// load time, and bun:test's mock.module is process-global (mocking env in
// this test would clobber sibling tests that depend on `env.PORT`).
//
// We don't actually need a working LAMBDA configuration for these tests:
// the rate-limit check runs BEFORE the LAMBDA_API_KEY / LAMBDA_BASE_URL
// pre-flight, so accepted requests return 503 (LLM unconfigured) and
// rate-limited requests return 429 — both responses are observable
// without a real OpenAI client.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/x/voice", () => ({
  loadVoice: async () => [],
  selectExamples: () => [],
  formatExamplesForPrompt: () => "",
}));

mock.module("@/lib/x/rules", () => ({
  loadRules: async () => ({ banned_phrases: [], required_disclaimers: [] }),
  formatRulesForPrompt: () => "",
}));

import { __resetRateLimitForTests } from "@/lib/rate-limit";

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

function makeReq(
  body: unknown,
  opts: {
    auth?: boolean;
    channel?: string;
  } = {},
): Request {
  const headers: Record<string, string> = {
    origin: "http://127.0.0.1:3000",
    "content-type": "application/json",
  };
  if (opts.auth !== false) {
    headers.authorization = "Bearer test-token-for-route-tests-12345";
  }
  return new Request(
    `http://127.0.0.1:3000/api/channels/${opts.channel ?? "x"}/draft`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    },
  );
}

function makeCtx(channel = "x"): { params: Promise<{ channel: string }> } {
  return { params: Promise.resolve({ channel }) };
}

describe("API /api/channels/[channel]/draft — A#12 rate limit", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    __resetRateLimitForTests();
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  // A#12: rate limit triggers AFTER 10 accepted requests in the window.
  // Accepted requests return 503 because the LAMBDA env isn't configured
  // in tests — that's fine: 503 means rate-limit allowed the request
  // through to the env-check step. The 11th call must be 429, proving
  // the bucket drained.
  test("A#12 11th request in same minute is 429 (rate-limited)", async () => {
    const { POST } = await import("../route");
    for (let i = 0; i < 10; i += 1) {
      const res = await POST(makeReq({ prompt: "hi" }), makeCtx() as never);
      // Either accepted (503 = passed rate limit, hit unconfigured env) or
      // 200 (full happy-path when env happens to be set). Should never be
      // 429 within the first 10.
      expect([200, 503]).toContain(res.status);
    }
    const overflow = await POST(makeReq({ prompt: "hi" }), makeCtx() as never);
    expect(overflow.status).toBe(429);
  });

  test("A#12 different channels have independent budgets", async () => {
    const { POST } = await import("../route");
    for (let i = 0; i < 10; i += 1) {
      await POST(
        makeReq({ prompt: "x" }, { channel: "x" }),
        makeCtx("x") as never,
      );
    }
    // Email channel still has its full budget — must NOT be 429.
    const res = await POST(
      makeReq({ prompt: "x" }, { channel: "email" }),
      makeCtx("email") as never,
    );
    expect(res.status).not.toBe(429);
  });

  test("404 unknown channel", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ prompt: "x" }, { channel: "tiktok" }),
      makeCtx("tiktok") as never,
    );
    expect(res.status).toBe(404);
  });

  test("401 without bearer", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ prompt: "x" }, { auth: false }),
      makeCtx() as never,
    );
    expect(res.status).toBe(401);
  });
});
