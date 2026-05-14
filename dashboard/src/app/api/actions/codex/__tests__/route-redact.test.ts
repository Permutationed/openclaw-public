// BUG_AUDIT #048: /api/actions/codex must NOT echo raw exception
// text from puppetCodex (Playwright/codex error strings can include
// absolute paths and stack frames).

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/codex-puppet", () => ({
  puppetCodex: async () => {
    throw new Error(
      "playwright: page.click timed out\n    at fn (/abs/path/to/codex/internal.ts:88:5)",
    );
  },
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/actions/codex — BUG_AUDIT #048 redaction", () => {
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

  test("500 response body redacts absolute path + stack frame", async () => {
    const { POST } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/actions/codex", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "hi" }),
    });
    const res = await POST(req, undefined as never);
    expect(res.status).toBe(500);
    const body = await res.json();
    const wire = JSON.stringify(body);
    expect(wire).not.toContain("at fn (");
    expect(wire).not.toContain("/abs/path/to/");
    expect(wire).not.toContain("playwright:");
    expect(body.error).toBe("codex run failed");
  });

  test("source: every catch goes through respondError, no raw err.message returns", async () => {
    const src = await fs.readFile(
      "src/app/api/actions/codex/route.ts",
      "utf8",
    );
    expect(src).toContain("respondError");
    expect(src).not.toMatch(/return NextResponse\.json\(\s*\{\s*error:\s*\(?err as Error\)?\.message/);
    expect(src).not.toMatch(/error:\s*String\(\(?err as Error\)?\?\.message/);
  });
});
