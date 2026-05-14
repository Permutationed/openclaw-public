// BUG_AUDIT #049 — qwen-chat must rebuild its cached OpenAI client when
// LAMBDA_API_KEY (rotated in keychain) or LAMBDA_BASE_URL changes.
//
// Strategy: mock @/lib/env so the test can mutate the values getClient()
// reads, then assert that the cache key tracked by qwen-chat reflects the
// new inputs and that a different OpenAI instance is returned.

import { test, expect, describe, beforeEach, mock } from "bun:test";

let mockApiKey = "key-A";
let mockBaseURL = "https://lambda-a.test";
const mockHome = process.env.HOME ?? "/tmp/openclaw-home";

mock.module("@/lib/env", () => ({
  env: {
    get HOME() {
      return process.env.HOME ?? mockHome;
    },
    get OPENCLAW_DIR() {
      return `${process.env.HOME ?? mockHome}/.openclaw`;
    },
    get CAMPAIGNS_DIR() {
      return `${process.env.HOME ?? mockHome}/Documents/openclaw-runs/campaigns`;
    },
    get LAMBDA_BASE_URL() {
      return mockBaseURL;
    },
    LAMBDA_MODEL: "Qwen/test",
  },
  getLambdaApiKey: () => mockApiKey,
}));

// The OpenAI SDK refuses to construct in browser-like environments
// (bun:test trips that check). For cache-key behavior we only care that
// `new OpenAI({...})` returns a fresh instance per call with the inputs we
// passed in, so a minimal stub suffices.
mock.module("openai", () => {
  return {
    default: class FakeOpenAI {
      apiKey: string;
      baseURL: string;
      constructor(opts: { apiKey: string; baseURL: string; timeout?: number }) {
        this.apiKey = opts.apiKey;
        this.baseURL = opts.baseURL;
      }
    },
  };
});

const {
  __resetQwenClientForTests,
  __peekQwenClientCacheKeyForTests,
  __getClientForTests,
} = await import("../llm/qwen-chat");

describe("qwen-chat — BUG_AUDIT #049 cache invalidation", () => {
  beforeEach(() => {
    __resetQwenClientForTests();
    mockApiKey = "key-A";
    mockBaseURL = "https://lambda-a.test";
  });

  test("first call builds + caches the client", () => {
    expect(__peekQwenClientCacheKeyForTests()).toBeNull();
    const c = __getClientForTests();
    expect(c).toBeDefined();
    expect(__peekQwenClientCacheKeyForTests()).toEqual({
      apiKey: "key-A",
      baseURL: "https://lambda-a.test",
    });
  });

  test("repeat call with same key+url returns the SAME cached instance", () => {
    const c1 = __getClientForTests();
    const c2 = __getClientForTests();
    expect(c1).toBe(c2);
  });

  test("rotating LAMBDA_API_KEY rebuilds the client (different instance)", () => {
    const c1 = __getClientForTests();
    mockApiKey = "key-B-rotated";
    const c2 = __getClientForTests();
    expect(c2).not.toBe(c1);
    expect(__peekQwenClientCacheKeyForTests()).toEqual({
      apiKey: "key-B-rotated",
      baseURL: "https://lambda-a.test",
    });
  });

  test("changing LAMBDA_BASE_URL rebuilds the client (different instance)", () => {
    const c1 = __getClientForTests();
    mockBaseURL = "https://lambda-b.test";
    const c2 = __getClientForTests();
    expect(c2).not.toBe(c1);
    expect(__peekQwenClientCacheKeyForTests()).toEqual({
      apiKey: "key-A",
      baseURL: "https://lambda-b.test",
    });
  });

  test("empty/unset api key falls back to 'EMPTY' sentinel and is cached on that key", () => {
    mockApiKey = "";
    const c1 = __getClientForTests();
    expect(__peekQwenClientCacheKeyForTests()).toEqual({
      apiKey: "EMPTY",
      baseURL: "https://lambda-a.test",
    });
    // Same call: still cached.
    const c2 = __getClientForTests();
    expect(c2).toBe(c1);
    // Now a real key arrives — must rebuild.
    mockApiKey = "real-key";
    const c3 = __getClientForTests();
    expect(c3).not.toBe(c1);
    expect(__peekQwenClientCacheKeyForTests()?.apiKey).toBe("real-key");
  });
});
