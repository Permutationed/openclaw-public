// BUG_AUDIT #048: /api/email/campaigns/[slug]/review must NOT echo
// raw exception text from regenerateReview / getCampaign / Bedrock.
// Both the GET cache-only path and the POST refresh path now go
// through respondError.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";

mock.module("@/lib/email/campaigns", () => ({
  assertSafeSlug: (s: string) => {
    if (!s) throw new Error("slug required");
  },
  getCampaign: async () => {
    throw new Error(
      "bedrock invoke failed\n    at fn (/abs/path/to/email/lambda.ts:91:5)",
    );
  },
  campaignDir: (s: string) => `/tmp/test/${s}`,
}));

mock.module("@/lib/email/campaign-review", () => ({
  loadCampaignReview: async () => null,
  regenerateReview: async () => {
    throw new Error(
      "bedrock invoke failed\n    at fn (/abs/path/to/email/lambda.ts:91:5)",
    );
  },
}));

// Note: don't mock @/lib/rate-limit — bun:test mocks are process-global
// and that would clobber the sibling route.test.ts which imports the
// real `__resetRateLimitForTests`. The real rate-limit allows the first
// 3 takes within a 5-minute window, so a single POST in this test
// passes through cleanly.

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/email/campaigns/[slug]/review — BUG_AUDIT #048 redaction", () => {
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

  test("GET 500 redacts absolute path + stack frame", async () => {
    const { GET } = await import("../route");
    const req = new Request(
      "http://127.0.0.1:3000/api/email/campaigns/foo/review",
      {
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      },
    );
    const ctx = { params: Promise.resolve({ slug: "foo" }) };
    const res = await GET(req, ctx as never);
    expect(res.status).toBe(500);
    const body = await res.json();
    const wire = JSON.stringify(body);
    expect(wire).not.toContain("at fn (");
    expect(wire).not.toContain("/abs/path/to/");
    expect(wire).not.toContain("bedrock invoke failed");
    expect(body.error).toBe("campaign review failed");
  });

  test("POST 500 redacts absolute path + stack frame", async () => {
    const { POST } = await import("../route");
    const req = new Request(
      "http://127.0.0.1:3000/api/email/campaigns/foo/review",
      {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "refresh" }),
      },
    );
    const ctx = { params: Promise.resolve({ slug: "foo" }) };
    const res = await POST(req, ctx as never);
    expect(res.status).toBe(500);
    const body = await res.json();
    const wire = JSON.stringify(body);
    expect(wire).not.toContain("at fn (");
    expect(wire).not.toContain("/abs/path/to/");
    expect(wire).not.toContain("bedrock invoke failed");
    expect(body.error).toBe("campaign review failed");
  });

  test("source: every catch goes through respondError, no raw err.message returns", async () => {
    const src = await fs.readFile(
      "src/app/api/email/campaigns/[slug]/review/route.ts",
      "utf8",
    );
    expect(src).toContain("respondError");
    expect(src).not.toMatch(/return NextResponse\.json\(\s*\{\s*error:\s*msg\b/);
    expect(src).not.toMatch(/return NextResponse\.json\(\s*\{\s*error:\s*\(?err as Error\)?\.message/);
  });
});
