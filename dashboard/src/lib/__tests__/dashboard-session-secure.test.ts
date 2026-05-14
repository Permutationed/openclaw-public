import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { requestIsSecure } from "../dashboard-session";

// BUG_AUDIT #051 — requestIsSecure treated any client-supplied
// x-forwarded-proto: https header as proof of TLS, so a direct HTTP
// caller could spoof it and force-set Secure cookies that browsers
// then discarded — breaking login on plain-HTTP local dashboards.
// The forwarded-proto check must only fire when the operator has
// explicitly opted in via OPENCLAW_TRUST_FORWARDED_PROTO=true.

const ORIGINAL_TRUST = process.env.OPENCLAW_TRUST_FORWARDED_PROTO;

function reqWith({
  url,
  xfp,
}: {
  url: string;
  xfp?: string;
}): Request {
  const headers = new Headers();
  if (xfp !== undefined) headers.set("x-forwarded-proto", xfp);
  return new Request(url, { headers });
}

describe("BUG_AUDIT #051 — requestIsSecure trusts X-Forwarded-Proto only when opted-in", () => {
  beforeEach(() => {
    Reflect.deleteProperty(process.env, "OPENCLAW_TRUST_FORWARDED_PROTO");
  });
  afterEach(() => {
    if (ORIGINAL_TRUST === undefined) {
      Reflect.deleteProperty(process.env, "OPENCLAW_TRUST_FORWARDED_PROTO");
    } else {
      process.env.OPENCLAW_TRUST_FORWARDED_PROTO = ORIGINAL_TRUST;
    }
  });

  test("https:// URL is always trusted (regardless of env)", () => {
    expect(requestIsSecure(reqWith({ url: "https://example.com/api/test" }))).toBe(true);
  });

  test("http:// URL with spoofed x-forwarded-proto: https is NOT trusted when env unset", () => {
    expect(
      requestIsSecure(
        reqWith({ url: "http://127.0.0.1:3000/api/test", xfp: "https" }),
      ),
    ).toBe(false);
  });

  test("http:// URL with x-forwarded-proto: https IS trusted when OPENCLAW_TRUST_FORWARDED_PROTO=true", () => {
    process.env.OPENCLAW_TRUST_FORWARDED_PROTO = "true";
    expect(
      requestIsSecure(
        reqWith({ url: "http://127.0.0.1:3000/api/test", xfp: "https" }),
      ),
    ).toBe(true);
  });

  test("http:// URL with no forwarded-proto header is not trusted", () => {
    expect(
      requestIsSecure(reqWith({ url: "http://127.0.0.1:3000/api/test" })),
    ).toBe(false);
  });

  test("opt-in + comma-list forwarded-proto picks the leftmost (originator) value", () => {
    process.env.OPENCLAW_TRUST_FORWARDED_PROTO = "true";
    expect(
      requestIsSecure(
        reqWith({ url: "http://127.0.0.1:3000/api/test", xfp: "https, http" }),
      ),
    ).toBe(true);
    expect(
      requestIsSecure(
        reqWith({ url: "http://127.0.0.1:3000/api/test", xfp: "http, https" }),
      ),
    ).toBe(false);
  });

  test("opt-in only honors the literal 'true' (not '1' or 'yes')", () => {
    process.env.OPENCLAW_TRUST_FORWARDED_PROTO = "1";
    expect(
      requestIsSecure(
        reqWith({ url: "http://127.0.0.1:3000/api/test", xfp: "https" }),
      ),
    ).toBe(false);
  });
});
