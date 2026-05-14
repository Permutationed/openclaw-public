import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import {
  SESSION_COOKIE_NAME,
  buildSessionSetCookie,
  computeSessionToken,
  requestIsSecure,
  verifySessionToken,
  __resetProcessSecretForTests,
} from "../dashboard-session";

const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("D#5 session cookie expiry + Secure flag", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-abcdef0123456789";
    __resetProcessSecretForTests();
  });
  afterEach(() => {
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("freshly-minted cookie verifies", () => {
    const c = computeSessionToken();
    expect(verifySessionToken(c)).toBe(true);
  });

  test("cookie format is v2.<scope>.<exp>.<nonce>.<hmac> (Codex adv #4)", () => {
    // Codex adversarial-review #4 added a scope claim. New cookies are
    // v2.<scope>.<exp>.<nonce>.<hmac>; v1 is still accepted (legacy compat,
    // treated as scope=rw) but new mints are v2.
    const c = computeSessionToken();
    const parts = c.split(".");
    expect(parts.length).toBe(5);
    expect(parts[0]).toBe("v2");
    expect(["r", "rw"]).toContain(parts[1]);
    expect(Number.isFinite(Number(parts[2]))).toBe(true);
  });

  test("expired cookie is rejected (exp in the past)", () => {
    // Mint a cookie with a 1ms expiry then sleep through it.
    const c = computeSessionToken(0);
    // 0 sec means exp = now; advance.
    const realDateNow = Date.now;
    Date.now = () => realDateNow() + 5_000;
    try {
      expect(verifySessionToken(c)).toBe(false);
    } finally {
      Date.now = realDateNow;
    }
  });

  test("legacy fixed-string cookie (pre-D#5 format) is rejected", () => {
    // The old format was a single 64-hex-char string with no dots.
    expect(verifySessionToken("a".repeat(64))).toBe(false);
    expect(verifySessionToken("not-a-cookie")).toBe(false);
  });

  test("tampered exp invalidates the signature", () => {
    const c = computeSessionToken();
    const parts = c.split(".");
    parts[1] = String(Number(parts[1]) + 60_000); // push expiry out
    expect(verifySessionToken(parts.join("."))).toBe(false);
  });

  test("two cookies issued back-to-back differ (nonce)", () => {
    const a = computeSessionToken();
    const b = computeSessionToken();
    expect(a).not.toBe(b);
    expect(verifySessionToken(a)).toBe(true);
    expect(verifySessionToken(b)).toBe(true);
  });

  test("buildSessionSetCookie omits Secure by default (HTTP dev mode)", () => {
    const c = buildSessionSetCookie();
    expect(c).not.toContain("Secure");
  });

  test("buildSessionSetCookie({secure:true}) appends Secure", () => {
    const c = buildSessionSetCookie({ secure: true });
    expect(c).toContain("Secure");
  });

  test("requestIsSecure honors x-forwarded-proto=https only with explicit opt-in (BUG_AUDIT #051)", () => {
    const req = new Request("http://example.com/foo", {
      headers: { "x-forwarded-proto": "https" },
    });
    // By default (no OPENCLAW_TRUST_FORWARDED_PROTO) the header is NOT
    // trusted, because a direct HTTP client could spoof it.
    const prev = process.env.OPENCLAW_TRUST_FORWARDED_PROTO;
    Reflect.deleteProperty(process.env, "OPENCLAW_TRUST_FORWARDED_PROTO");
    try {
      expect(requestIsSecure(req)).toBe(false);
      // Opt-in via env: now the upstream proxy's header is honored.
      process.env.OPENCLAW_TRUST_FORWARDED_PROTO = "true";
      expect(requestIsSecure(req)).toBe(true);
    } finally {
      if (prev === undefined) {
        Reflect.deleteProperty(process.env, "OPENCLAW_TRUST_FORWARDED_PROTO");
      } else {
        process.env.OPENCLAW_TRUST_FORWARDED_PROTO = prev;
      }
    }
  });

  test("requestIsSecure honors URL https://", () => {
    const req = new Request("https://example.com/foo");
    expect(requestIsSecure(req)).toBe(true);
  });

  test("requestIsSecure returns false for plain HTTP", () => {
    const req = new Request("http://127.0.0.1:18790/foo");
    expect(requestIsSecure(req)).toBe(false);
  });

  test("legacy non-versioned cookie does not authenticate (replay defense)", () => {
    // Simulate a captured pre-fix cookie value (a hex digest).
    const legacy = "abcdef".repeat(10).slice(0, 64);
    expect(verifySessionToken(legacy)).toBe(false);
  });

  test("cookie name in Set-Cookie matches SESSION_COOKIE_NAME", () => {
    const c = buildSessionSetCookie();
    expect(c.startsWith(`${SESSION_COOKIE_NAME}=`)).toBe(true);
  });
});
