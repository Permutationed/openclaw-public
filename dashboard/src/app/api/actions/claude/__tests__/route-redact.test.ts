// BUG_AUDIT #048: /api/actions/claude must NOT echo raw exception
// text (absolute paths, vendor stack frames, env hints) to clients.
// Both the boot and the runClaudeOnce catch paths now go through
// `respondError(500, "<stable message>", err)`.
//
// This test mocks `runClaudeOnce` to throw an Error whose message
// contains a fake-but-realistic absolute-path stack frame, then
// asserts the response body is the curated public string and does
// NOT contain the raw frame.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/claude-spawn", () => ({
  runClaude: async function* () {
    /* unused in this test path */
  },
  runClaudeOnce: async () => {
    const err = new Error(
      "EACCES: permission denied\n    at fn (/abs/path/to/secret/file.ts:42:13)",
    );
    throw err;
  },
}));

mock.module("@/lib/cwd-policy", () => ({
  ALLOWED_CWD_DESCRIPTION: "test",
  isAllowedCwd: () => true,
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/actions/claude — BUG_AUDIT #048 redaction", () => {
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
    const req = new Request("http://127.0.0.1:3000/api/actions/claude", {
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
    expect(wire).not.toContain("EACCES");
    // and the stable public message IS present
    expect(body.error).toBe("claude run failed");
  });

  test("source: every catch goes through respondError, no raw err.message returns", async () => {
    const src = await fs.readFile(
      "src/app/api/actions/claude/route.ts",
      "utf8",
    );
    expect(src).toContain("respondError");
    expect(src).not.toMatch(/return NextResponse\.json\(\s*\{\s*error:\s*\(?err as Error\)?\.message/);
    expect(src).not.toMatch(/error:\s*String\(\(?err as Error\)?\?\.message/);
  });
});
