// BUG_AUDIT #053 — POST /api/channels/[channel]/draft must wrap the
// upstream OpenAI/Lambda call with AbortSignal.timeout(30s) and surface
// TimeoutError/AbortError as 504 (gateway timeout) instead of the
// generic 500 used for everything else.
//
// We mock the OpenAI client to throw a TimeoutError synthetically, then
// assert the route returns 504. Auth and rate-limit machinery are also
// mocked so the test exercises only the catch-block classification.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

// Mock OpenAI SDK so client.chat.completions.create() throws TimeoutError.
mock.module("openai", () => ({
  default: class FakeOpenAI {
    chat: {
      completions: {
        create: (
          _args: unknown,
          _opts?: { signal?: AbortSignal },
        ) => Promise<unknown>;
      };
    };
    constructor(_opts: { apiKey: string; baseURL: string }) {
      this.chat = {
        completions: {
          create: async () => {
            throw Object.assign(new Error("simulated upstream timeout"), {
              name: "TimeoutError",
            });
          },
        },
      };
    }
  },
}));

// Mock env so the LAMBDA_API_KEY/BASE_URL pre-checks pass and we reach
// the try-block where the timeout will fire.
mock.module("@/lib/env", () => ({
  env: {
    HOME: "/tmp/openclaw-draft-timeout",
    LAMBDA_BASE_URL: "https://lambda.test",
    LAMBDA_MODEL: "Qwen/test",
    RUNS_DIR: "/tmp/openclaw-draft-timeout/runs",
  },
  getLambdaApiKey: () => "test-lambda-key",
  getOpenclawToken: () => process.env.OPENCLAW_TOKEN ?? "",
}));

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

// Voice/rules loaders aren't relevant; return empty so `buildSystemForChannel`
// short-circuits to the default SYS prompt.
mock.module("@/lib/x/voice", () => ({
  loadVoice: async () => [],
  selectExamples: () => [],
  formatExamplesForPrompt: () => "",
}));
mock.module("@/lib/x/rules", () => ({
  loadRules: async () => ({ banned_phrases: [], required_disclaimers: [] }),
  formatRulesForPrompt: () => "",
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("POST /api/channels/[channel]/draft — BUG_AUDIT #053 upstream timeout", () => {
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

  test("upstream TimeoutError surfaces as 504, not 500", async () => {
    const { POST } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/channels/x/draft", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "say hi" }),
    });
    const res = await POST(req, { params: Promise.resolve({ channel: "x" }) });
    expect(res.status).toBe(504);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/upstream timeout/i);
  });

  test("source: completions.create() is called with an AbortSignal.timeout(30000) options arg", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(
      new URL("../route.ts", import.meta.url),
      "utf8",
    );
    // The signal is passed as a second argument to create(...).
    expect(src).toMatch(/AbortSignal\.timeout\(\s*30[_\s]?000\s*\)/);
    expect(src).toMatch(/signal:\s*AbortSignal\.timeout/);
  });
});
