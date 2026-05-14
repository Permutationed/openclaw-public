import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { requireAuth } from "../request-auth";
import {
  SESSION_COOKIE_NAME,
  computeSessionToken,
  __resetProcessSecretForTests,
} from "../dashboard-session";

/**
 * BUG_AUDIT #004 — app-janitor session auth skipped Origin/Referer checks,
 * leaving a CSRF gap on mutating requests. The fix gates the cookie-auth
 * short-circuit on a same-origin check for POST/PUT/PATCH/DELETE.
 *
 * GET/HEAD/OPTIONS remain exempt so plain navigations keep working.
 *
 * We mint a real signed session cookie via the existing helpers in
 * `dashboard-session.ts` rather than mocking the module; that keeps the
 * test honest about the real wire format and avoids `mock.module`
 * evaluation-order pitfalls under bun:test + TS path aliases.
 */

const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;
const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;

function mockReq(opts: {
  cookie?: string;
  origin?: string;
  referer?: string;
  host?: string;
  method?: string;
  contentType?: string;
}): Request {
  const headers = new Headers();
  if (opts.cookie) headers.set("cookie", opts.cookie);
  if (opts.origin) headers.set("origin", opts.origin);
  if (opts.referer) headers.set("referer", opts.referer);
  if (opts.host) headers.set("host", opts.host);
  if (opts.contentType) headers.set("content-type", opts.contentType);
  const method = opts.method ?? "POST";
  const init: RequestInit = { method, headers };
  if (method !== "GET" && method !== "HEAD") init.body = JSON.stringify({});
  return new Request("http://127.0.0.1:18790/api/foo", init);
}

describe("requireAuth — CSRF gate on cookie auth (BUG_AUDIT #004)", () => {
  beforeEach(() => {
    // A configured token unblocks the cookie-mint path (so the cookie HMAC
    // is stable across calls in this describe block).
    process.env.OPENCLAW_TOKEN = "test-token-abcdef0123456789";
    delete process.env.OPENCLAW_LOCAL_TRUSTED;
    __resetProcessSecretForTests();
  });
  afterEach(() => {
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
  });

  test("rejects POST with valid cookie but no Origin/Referer", () => {
    const validCookie = computeSessionToken();
    const res = requireAuth(
      mockReq({
        cookie: `${SESSION_COOKIE_NAME}=${validCookie}`,
        host: "127.0.0.1:18790",
        contentType: "application/json",
      }),
    );
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
  });

  test("rejects POST whose Origin host differs from request host", () => {
    const validCookie = computeSessionToken();
    const res = requireAuth(
      mockReq({
        cookie: `${SESSION_COOKIE_NAME}=${validCookie}`,
        origin: "https://evil.example",
        host: "127.0.0.1:18790",
        contentType: "application/json",
      }),
    );
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
  });

  test("accepts POST whose Origin host matches request host", () => {
    const validCookie = computeSessionToken();
    const res = requireAuth(
      mockReq({
        cookie: `${SESSION_COOKIE_NAME}=${validCookie}`,
        origin: "http://127.0.0.1:18790",
        host: "127.0.0.1:18790",
        contentType: "application/json",
      }),
    );
    expect(res).toBeNull();
  });

  test("accepts POST whose Referer host matches request host when Origin missing", () => {
    const validCookie = computeSessionToken();
    const res = requireAuth(
      mockReq({
        cookie: `${SESSION_COOKIE_NAME}=${validCookie}`,
        referer: "http://127.0.0.1:18790/some/path",
        host: "127.0.0.1:18790",
        contentType: "application/json",
      }),
    );
    expect(res).toBeNull();
  });

  test("rejects POST whose Referer host differs from request host", () => {
    const validCookie = computeSessionToken();
    const res = requireAuth(
      mockReq({
        cookie: `${SESSION_COOKIE_NAME}=${validCookie}`,
        referer: "https://evil.example/landing",
        host: "127.0.0.1:18790",
        contentType: "application/json",
      }),
    );
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
  });

  test("accepts GET (CSRF gate only applies to mutating methods)", () => {
    const validCookie = computeSessionToken();
    const res = requireAuth(
      mockReq({
        method: "GET",
        cookie: `${SESSION_COOKIE_NAME}=${validCookie}`,
      }),
    );
    expect(res).toBeNull();
  });

  test("accepts HEAD with valid cookie regardless of Origin", () => {
    const validCookie = computeSessionToken();
    const res = requireAuth(
      mockReq({
        method: "HEAD",
        cookie: `${SESSION_COOKIE_NAME}=${validCookie}`,
        origin: "https://evil.example",
      }),
    );
    expect(res).toBeNull();
  });
});

describe("requireAuth — scope-aware cookie gate (Codex adv #4)", () => {
  // Codex adversarial-review round 4 (2026-05-11): cookies carry a scope.
  // proxy.ts auto-mints scope=r (safe methods only). /api/auth/login mints
  // scope=rw (any method). Mutating routes require scope=rw cookie OR bearer.
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-abcdef0123456789";
    delete process.env.OPENCLAW_LOCAL_TRUSTED;
    __resetProcessSecretForTests();
  });
  afterEach(() => {
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
  });

  test("scope=r cookie + POST REJECTED (proxy-replay closed via app-janitor)", () => {
    const ds = require("../dashboard-session");
    const roCookie = ds.computeSessionToken({ scope: ds.SESSION_SCOPE_RO });
    const res = requireAuth(
      mockReq({
        method: "POST",
        cookie: `${SESSION_COOKIE_NAME}=${roCookie}`,
        origin: "http://127.0.0.1:18790",
        host: "127.0.0.1:18790",
      }),
    );
    expect(res).not.toBeNull();
    // Falls through to bearer check → 401 since no bearer.
    expect(res!.status).toBe(401);
  });

  test("scope=r cookie + PUT/PATCH/DELETE all REJECTED", () => {
    const ds = require("../dashboard-session");
    const roCookie = ds.computeSessionToken({ scope: ds.SESSION_SCOPE_RO });
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const res = requireAuth(
        mockReq({
          method,
          cookie: `${SESSION_COOKIE_NAME}=${roCookie}`,
          origin: "http://127.0.0.1:18790",
          host: "127.0.0.1:18790",
        }),
      );
      expect(res).not.toBeNull();
      expect(res!.status).toBe(401);
    }
  });

  test("scope=r cookie + GET in NON-trusted mode REJECTED (Codex adv #6)", () => {
    // In non-trusted mode (production), scope=r cookies carried over from a
    // prior trusted-mode session must NOT authorize anything.
    const ds = require("../dashboard-session");
    const roCookie = ds.computeSessionToken({ scope: ds.SESSION_SCOPE_RO });
    const res = requireAuth(
      mockReq({
        method: "GET",
        cookie: `${SESSION_COOKIE_NAME}=${roCookie}`,
        origin: "http://127.0.0.1:18790",
        host: "127.0.0.1:18790",
      }),
    );
    expect(res).not.toBeNull();   // 401 — falls through to bearer check
  });

  test("scope=r cookie + GET in TRUSTED mode + same-host Origin ACCEPTED", () => {
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
    const ds = require("../dashboard-session");
    const roCookie = ds.computeSessionToken({ scope: ds.SESSION_SCOPE_RO });
    const res = requireAuth(
      mockReq({
        method: "GET",
        cookie: `${SESSION_COOKIE_NAME}=${roCookie}`,
        origin: "http://127.0.0.1:18790",
        host: "127.0.0.1:18790",
      }),
    );
    expect(res).toBeNull();
  });

  test("Codex adv #7: scope=r cookie + GET in TRUSTED mode WITHOUT Origin/Referer REJECTED", () => {
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
    const ds = require("../dashboard-session");
    const roCookie = ds.computeSessionToken({ scope: ds.SESSION_SCOPE_RO });
    const res = requireAuth(
      mockReq({
        method: "GET",
        cookie: `${SESSION_COOKIE_NAME}=${roCookie}`,
        host: "127.0.0.1:18790",
      }),
    );
    expect(res).not.toBeNull();
  });

  test("Codex adv #9: trusted-mode GET with forged Sec-Fetch-Site but no Origin REJECTED", () => {
    // Non-browser caller can set Sec-Fetch-Site: same-origin via curl.
    // The pre-#9 code would let this through; the fix requires real
    // Origin or Referer headers (still forgeable but raises the bar).
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
    const req = new Request("http://127.0.0.1:18790/api/foo", {
      method: "GET",
      headers: {
        host: "127.0.0.1:18790",
        "sec-fetch-site": "same-origin",
      },
    });
    expect(requireAuth(req)).not.toBeNull();
  });

  test("Codex adv #9: trusted-mode GET with allowed same-host Origin ACCEPTED", () => {
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
    const req = new Request("http://127.0.0.1:18790/api/foo", {
      method: "GET",
      headers: {
        host: "127.0.0.1:18790",
        origin: "http://127.0.0.1:18790",
      },
    });
    expect(requireAuth(req)).toBeNull();
  });

  test("scope=rw cookie + POST ACCEPTED (bearer-issued, mutating-capable)", () => {
    const ds = require("../dashboard-session");
    const rwCookie = ds.computeSessionToken({ scope: ds.SESSION_SCOPE_RW });
    const res = requireAuth(
      mockReq({
        method: "POST",
        cookie: `${SESSION_COOKIE_NAME}=${rwCookie}`,
        origin: "http://127.0.0.1:18790",
        host: "127.0.0.1:18790",
        contentType: "application/json",
      }),
    );
    expect(res).toBeNull();
  });

  test("bearer + POST ACCEPTED (legit non-browser caller, no cookie needed)", () => {
    const req = new Request("http://127.0.0.1:18790/api/foo", {
      method: "POST",
      headers: {
        host: "127.0.0.1:18790",
        authorization: "Bearer test-token-abcdef0123456789",
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(requireAuth(req)).toBeNull();
  });
});
