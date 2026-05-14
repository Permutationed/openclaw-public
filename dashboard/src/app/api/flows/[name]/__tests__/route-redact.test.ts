// BUG_AUDIT #048: /api/flows/[name] previously returned raw
// `(err as Error).message` from the flow runner catch block. Flows
// wrap Claude/Playwright/git subprocesses whose error strings can
// include absolute paths and vendor stack frames; redact those.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";

mock.module("@/lib/flows/registry", () => ({
  FLOWS: {
    redact_test_flow: {
      name: "redact_test_flow",
      description: "stub for #048 redaction test",
      defaultCron: "*/15 * * * *",
      run: async () => {
        throw new Error(
          "git push failed\n    at fn (/abs/path/to/flows/git.ts:12:3)",
        );
      },
    },
  },
}));

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/flows/[name] — BUG_AUDIT #048 redaction", () => {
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
    const req = new Request(
      "http://127.0.0.1:3000/api/flows/redact_test_flow",
      {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    const ctx = { params: Promise.resolve({ name: "redact_test_flow" }) };
    const res = await POST(req, ctx as never);
    expect(res.status).toBe(500);
    const body = await res.json();
    const wire = JSON.stringify(body);
    expect(wire).not.toContain("at fn (");
    expect(wire).not.toContain("/abs/path/to/");
    expect(wire).not.toContain("git push failed");
    expect(body.error).toBe("flow execution failed");
  });

  test("source: every catch goes through respondError, no raw err.message returns", async () => {
    const src = await fs.readFile(
      "src/app/api/flows/[name]/route.ts",
      "utf8",
    );
    expect(src).toContain("respondError");
    expect(src).not.toMatch(/return NextResponse\.json\(\s*\{\s*error:\s*\(?err as Error\)?\.message/);
    expect(src).not.toMatch(/error:\s*String\(\(?err as Error\)?\?\.message/);
  });
});
