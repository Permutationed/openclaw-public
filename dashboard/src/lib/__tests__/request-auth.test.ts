import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { requireAuth } from "../request-auth";

const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;
const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;

function makeReq(headers: Record<string, string>, method = "POST"): Request {
  return new Request("http://127.0.0.1:3000/api/test", {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : JSON.stringify({}),
  });
}

describe("requireAuth — strict (default)", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-abcdef0123456789";
    delete process.env.OPENCLAW_LOCAL_TRUSTED;
  });
  afterEach(() => {
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
  });

  test("BUG-A5-3: rejects POST with Sec-Fetch-Site=same-origin and no bearer", async () => {
    const r = requireAuth(
      makeReq({ "sec-fetch-site": "same-origin", "content-type": "application/json" }),
    );
    expect(r).not.toBeNull();
    expect(r?.status).toBe(401);
  });

  test("BUG-A5-3: rejects POST with Sec-Fetch-Site=none and no bearer", async () => {
    const r = requireAuth(
      makeReq({ "sec-fetch-site": "none", "content-type": "application/json" }),
    );
    expect(r).not.toBeNull();
    expect(r?.status).toBe(401);
  });

  test("accepts valid bearer", async () => {
    const r = requireAuth(
      makeReq({
        authorization: "Bearer test-token-abcdef0123456789",
        "content-type": "application/json",
      }),
    );
    expect(r).toBeNull();
  });

  test("rejects bearer with non-JSON POST", async () => {
    const r = requireAuth(
      makeReq({
        authorization: "Bearer test-token-abcdef0123456789",
        "content-type": "text/plain",
      }),
    );
    expect(r?.status).toBe(415);
  });

  test("503 when token unset", async () => {
    process.env.OPENCLAW_TOKEN = "short";
    const r = requireAuth(makeReq({ authorization: "Bearer x" }));
    expect(r?.status).toBe(503);
  });
});

describe("requireAuth — fail-closed when OPENCLAW_TOKEN unset (Codex follow-up #2)", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "short";
    delete process.env.OPENCLAW_LOCAL_TRUSTED;
  });
  afterEach(() => {
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
  });

  test("BUG-A5-3 Codex-2: no token, no trusted opt-in → 503 even with Sec-Fetch-Site=same-origin", () => {
    const r = requireAuth(
      makeReq({ "sec-fetch-site": "same-origin", "content-type": "application/json" }),
    );
    expect(r?.status).toBe(503);
  });
});

describe("requireAuth — OPENCLAW_LOCAL_TRUSTED=true (legacy)", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-abcdef0123456789";
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
  });
  afterEach(() => {
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
  });

  test("Codex adv #9: Sec-Fetch-Site alone is no longer sufficient (forgeable from non-browser)", async () => {
    // Sec-Fetch-Site: same-origin can be set by any local non-browser
    // caller. The legacy fallback honored it; #9 closed that and now
    // requires a real Origin/Referer header for the trusted-mode GET pass.
    const r = requireAuth(
      makeReq({ "sec-fetch-site": "same-origin" }, "GET"),
    );
    expect(r).not.toBeNull();
  });

  test("legacy: allows allowed Origin GET without bearer in trusted mode", async () => {
    const r = requireAuth(
      makeReq({
        origin: "http://127.0.0.1:18790",
        host: "127.0.0.1:18790",
      }, "GET"),
    );
    expect(r).toBeNull();
  });

  test("Codex follow-up #4: legacy POST with Sec-Fetch-Site=same-origin still REJECTED", async () => {
    const r = requireAuth(
      makeReq({ "sec-fetch-site": "same-origin", "content-type": "application/json" }),
    );
    expect(r?.status).toBe(401);
  });

  test("legacy: rejects Sec-Fetch-Site=none even on GET", async () => {
    const r = requireAuth(
      makeReq({ "sec-fetch-site": "none" }, "GET"),
    );
    expect(r?.status).toBe(401);
  });
});
