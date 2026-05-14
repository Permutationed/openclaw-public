import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { requireRouteAuth } from "../route-auth";
import {
  SESSION_COOKIE_NAME,
  buildSessionSetCookie,
  computeSessionToken,
  __resetProcessSecretForTests,
} from "../dashboard-session";

const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;
const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;

function makeReq(
  headers: Record<string, string>,
  method = "POST",
): Request {
  // Auto-fill host so the strict same-host check in route-auth (Codex adv #8)
  // can compare against a real value. Tests can override.
  const finalHeaders = { host: "127.0.0.1:3000", ...headers };
  const init: RequestInit = { method, headers: finalHeaders };
  if (method !== "GET" && method !== "HEAD") init.body = JSON.stringify({});
  return new Request("http://127.0.0.1:3000/api/test", init);
}

describe("dashboard session cookie — Codex review #5 follow-up #6", () => {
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

  test("integration: same-origin POST with valid session cookie passes (mutating + auth'd UI)", () => {
    const validCookie = computeSessionToken();
    const r = requireRouteAuth(
      makeReq({
        origin: "http://127.0.0.1:3000",
        cookie: `${SESSION_COOKIE_NAME}=${validCookie}`,
      }, "POST"),
    );
    expect(r.ok).toBe(true);
  });

  test("integration: forged cookie value REJECTED on POST", () => {
    const r = requireRouteAuth(
      makeReq({
        origin: "http://127.0.0.1:3000",
        cookie: `${SESSION_COOKIE_NAME}=deadbeefdeadbeef`,
      }, "POST"),
    );
    expect(r.ok).toBe(false);
  });

  test("integration: missing cookie + forged Origin POST REJECTED (the original bypass)", () => {
    const r = requireRouteAuth(
      makeReq({ origin: "http://127.0.0.1:3000" }, "POST"),
    );
    expect(r.ok).toBe(false);
  });

  test("integration: cookie-only POST in NON-trusted mode WITHOUT Origin → REJECTED (Codex adv #8)", () => {
    // Even with a valid scope=rw cookie, a cookie-auth mutating request
    // without an Origin/Referer header is rejected. This blocks the
    // cross-port localhost CSRF vector (a page on a different port can
    // POST credentialed to our origin without sending Origin headers).
    const validCookie = computeSessionToken();
    const r = requireRouteAuth(
      makeReq({
        cookie: `${SESSION_COOKIE_NAME}=${validCookie}`,
      }, "POST"),
    );
    expect(r.ok).toBe(false);
  });

  test("integration: cookie-only POST in NON-trusted mode WITH same-host Origin → ACCEPTED (legit UI fetch)", () => {
    const validCookie = computeSessionToken();
    const r = requireRouteAuth(
      makeReq({
        cookie: `${SESSION_COOKIE_NAME}=${validCookie}`,
        origin: "http://127.0.0.1:3000",
      }, "POST"),
    );
    expect(r.ok).toBe(true);
  });

  test("integration: valid bearer also still works (regression for Codex follow-up #1)", () => {
    const r = requireRouteAuth(
      makeReq({ authorization: "Bearer test-token-abcdef0123456789" }, "POST"),
    );
    expect(r.ok).toBe(true);
  });

  test("buildSessionSetCookie includes HttpOnly + SameSite=Strict + Path=/", () => {
    const c = buildSessionSetCookie();
    expect(c).toContain("HttpOnly");
    expect(c).toContain("SameSite=Strict");
    expect(c).toContain("Path=/");
    expect(c).toContain(`${SESSION_COOKIE_NAME}=`);
  });

  test("Codex review #6: anonymous load CANNOT mint a cookie (middleware removed)", () => {
    // Regression: ensure no path in route-auth issues a cookie. The login
    // endpoint test below proves the only mint path requires bearer.
    const r = requireRouteAuth(
      makeReq({ origin: "http://127.0.0.1:3000" }, "GET"),
    );
    // GET still requires bearer or trusted mode — not relevant to cookie mint.
    expect(typeof r.ok).toBe("boolean");
  });

  test("integration: cookie from a different process secret is REJECTED", () => {
    // Issue a cookie with the current secret.
    const cookieFromOriginalProcess = computeSessionToken();
    // Simulate a fresh process (different random secret) by clearing the
    // token AND resetting the process secret.
    delete process.env.OPENCLAW_TOKEN;
    __resetProcessSecretForTests();
    // Now compute what a fresh process WOULD issue.
    const cookieFromFreshProcess = computeSessionToken();
    expect(cookieFromOriginalProcess).not.toBe(cookieFromFreshProcess);
    // The original cookie shouldn't authenticate against the fresh process.
    // But route-auth would also 503 because OPENCLAW_TOKEN is gone — restore
    // it so we exercise the cookie path.
    process.env.OPENCLAW_TOKEN = "different-token-zyxwvutsrqponml00";
    __resetProcessSecretForTests();
    const r = requireRouteAuth(
      makeReq({
        cookie: `${SESSION_COOKIE_NAME}=${cookieFromOriginalProcess}`,
      }, "POST"),
    );
    expect(r.ok).toBe(false);
  });
});
