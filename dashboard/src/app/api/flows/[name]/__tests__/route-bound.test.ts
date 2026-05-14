// BUG_AUDIT #010: /api/flows/[name] must reject oversize bodies with 413
// BEFORE buffering — the route eventually invokes a flow runner (Claude
// subprocess, Playwright, etc.); oversize bodies must fail at the door.
// Cap: 256 KB. Empty body is still tolerated for flows that ignore args.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

// Stub the registry so the test doesn't depend on any flow's real
// implementation. memory_audit is the closest in-tree analog (no required
// args), so we mirror its shape — but with a fast no-op runner.
mock.module("@/lib/flows/registry", () => ({
  FLOWS: {
    memory_audit: {
      name: "memory_audit",
      description: "stub for #010 bound test",
      defaultCron: "*/15 * * * *",
      run: async () => ({ ok: true }),
    },
  },
}));

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/flows/[name] — BUG_AUDIT #010 body cap (256KB)", () => {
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
    const req = new Request("http://127.0.0.1:3000/api/flows/memory_audit", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "application/json",
        "content-length": "999999999",
      },
      body: JSON.stringify({ filler: "x" }),
    });
    const ctx = { params: Promise.resolve({ name: "memory_audit" }) };
    const res = await POST(req, ctx as never);
    expect(res.status).toBe(413);
  });

  test("empty body still accepted for args-less flow (no 400)", async () => {
    const { POST } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/flows/memory_audit", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-length": "0",
      },
    });
    const ctx = { params: Promise.resolve({ name: "memory_audit" }) };
    const res = await POST(req, ctx as never);
    expect(res.status).toBe(200);
  });
});
