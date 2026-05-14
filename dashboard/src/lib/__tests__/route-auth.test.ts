import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { requireRouteAuth } from "../route-auth";

const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;
const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;

function makeReq(headers: Record<string, string>, method = "POST"): Request {
  // Auto-fill host so the strict same-host check (Codex adv #8) can compare
  // against a real value. Tests that need to spoof Host can override.
  const finalHeaders = { host: "127.0.0.1:3000", ...headers };
  const init: RequestInit = { method, headers: finalHeaders };
  if (method !== "GET" && method !== "HEAD") {
    init.body = JSON.stringify({});
  }
  return new Request("http://127.0.0.1:3000/api/test", init);
}

describe("requireRouteAuth — strict (default)", () => {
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

  test("BUG-A5-2: rejects browser request from localhost without bearer (forged Origin attack closed)", () => {
    const r = requireRouteAuth(makeReq({ origin: "http://localhost:3000" }));
    expect(r.ok).toBe(false);
  });

  test("BUG-A5-2: rejects browser request from 127.0.0.1 without bearer", () => {
    const r = requireRouteAuth(makeReq({ origin: "http://127.0.0.1:3000" }));
    expect(r.ok).toBe(false);
  });

  test("rejects browser request from foreign origin", () => {
    const r = requireRouteAuth(makeReq({ origin: "http://evil.example.com" }));
    expect(r.ok).toBe(false);
  });

  test("rejects no Origin and no Authorization", () => {
    const r = requireRouteAuth(makeReq({}));
    expect(r.ok).toBe(false);
  });

  test("BUG-A5-2: rejects EventSource request with referer but no bearer", () => {
    const r = requireRouteAuth(
      makeReq({
        accept: "text/event-stream",
        "sec-fetch-site": "same-origin",
        referer: "http://127.0.0.1:3000/",
      }),
    );
    expect(r.ok).toBe(false);
  });

  test("rejects forged Sec-Fetch-Site + Referer without bearer", () => {
    // The SSE same-origin trust path was removed: both Sec-Fetch-Site and
    // Referer are settable by any local non-browser caller, so trusting
    // them is not a real auth signal.
    const r = requireRouteAuth(
      makeReq({
        "sec-fetch-site": "same-origin",
        accept: "text/event-stream",
        referer: "http://127.0.0.1:3000/",
      }),
    );
    expect(r.ok).toBe(false);
  });

  test("rejects no-Origin SSE-style request without bearer", () => {
    const r = requireRouteAuth(
      makeReq({
        accept: "text/event-stream",
        "sec-fetch-site": "same-origin",
      }),
    );
    expect(r.ok).toBe(false);
  });

  test("returns 503 when OPENCLAW_TOKEN is unset (no-Origin path)", () => {
    delete process.env.OPENCLAW_TOKEN;
    const r = requireRouteAuth(makeReq({ authorization: "Bearer anything" }));
    expect(r.ok).toBe(false);
  });

  test("accepts bearer token without Origin", () => {
    const r = requireRouteAuth(
      makeReq({ authorization: "Bearer test-token-abcdef0123456789" }),
    );
    expect(r.ok).toBe(true);
  });

  test("accepts bearer token alongside allowed Origin", () => {
    const r = requireRouteAuth(
      makeReq({
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-abcdef0123456789",
      }),
    );
    expect(r.ok).toBe(true);
  });

  test("rejects wrong bearer token even with allowed origin", () => {
    const r = requireRouteAuth(
      makeReq({
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer wrong",
      }),
    );
    expect(r.ok).toBe(false);
  });

  test("rejects wrong bearer token", () => {
    const r = requireRouteAuth(makeReq({ authorization: "Bearer wrong" }));
    expect(r.ok).toBe(false);
  });

  test("rejects malformed Authorization header", () => {
    const r = requireRouteAuth(makeReq({ authorization: "Basic xyz" }));
    expect(r.ok).toBe(false);
  });

  test("BUG-FIX: bearer comparison is constant-time (length-mismatch)", () => {
    // Smoke test that mismatched-length tokens don't crash and return false.
    const r = requireRouteAuth(makeReq({ authorization: "Bearer t" }));
    expect(r.ok).toBe(false);
  });
});

describe("requireRouteAuth — fail-closed when OPENCLAW_TOKEN unset (Codex follow-up #2)", () => {
  beforeEach(() => {
    delete process.env.OPENCLAW_TOKEN;
    delete process.env.OPENCLAW_LOCAL_TRUSTED;
  });
  afterEach(() => {
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
  });

  test("BUG-A5-2 Codex-2: no token + forged loopback Origin returns 401 (fail closed)", () => {
    const r = requireRouteAuth(makeReq({ origin: "http://127.0.0.1:3000" }));
    expect(r.ok).toBe(false);
  });

  test("BUG-A5-2 Codex-2: no token + forged Referer returns 401", () => {
    const r = requireRouteAuth(
      makeReq({
        accept: "text/event-stream",
        referer: "http://127.0.0.1:3000/",
      }),
    );
    expect(r.ok).toBe(false);
  });

  test("no-token + no-context returns 401", () => {
    const r = requireRouteAuth(makeReq({}));
    expect(r.ok).toBe(false);
  });

  test("explicit OPENCLAW_LOCAL_TRUSTED=true allows GET from loopback even without token", () => {
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
    const r = requireRouteAuth(
      makeReq({ origin: "http://127.0.0.1:3000" }, "GET"),
    );
    expect(r.ok).toBe(true);
  });

  test("Codex follow-up #4: trusted-mode POST without bearer is REJECTED (mutating method)", () => {
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
    const r = requireRouteAuth(
      makeReq({ origin: "http://127.0.0.1:3000" }, "POST"),
    );
    expect(r.ok).toBe(false);
  });

  test("OPENCLAW_LOCAL_TRUSTED=true + foreign Origin still rejected (CSRF defense)", () => {
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
    const r = requireRouteAuth(
      makeReq({ origin: "http://evil.example.com" }, "GET"),
    );
    expect(r.ok).toBe(false);
  });
});

describe("requireRouteAuth — OPENCLAW_LOCAL_TRUSTED=true (legacy dev mode)", () => {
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

  test("legacy: allows GET from localhost:3000", () => {
    const r = requireRouteAuth(
      makeReq({ origin: "http://localhost:3000" }, "GET"),
    );
    expect(r.ok).toBe(true);
  });

  test("legacy: allows GET from 127.0.0.1:3000", () => {
    const r = requireRouteAuth(
      makeReq({ origin: "http://127.0.0.1:3000" }, "GET"),
    );
    expect(r.ok).toBe(true);
  });

  test("legacy: still rejects foreign origin (CSRF)", () => {
    const r = requireRouteAuth(
      makeReq({ origin: "http://evil.example.com" }, "GET"),
    );
    expect(r.ok).toBe(false);
  });

  test("legacy: rejects no Origin and no Authorization (no implicit trust)", () => {
    const r = requireRouteAuth(makeReq({}, "GET"));
    expect(r.ok).toBe(false);
  });

  test("legacy: allows EventSource (GET) with allowed referer", () => {
    const r = requireRouteAuth(
      makeReq(
        {
          accept: "text/event-stream",
          referer: "http://127.0.0.1:3000/",
        },
        "GET",
      ),
    );
    expect(r.ok).toBe(true);
  });

  test("Codex follow-up #4: legacy POST from loopback Origin without bearer REJECTED", () => {
    const r = requireRouteAuth(
      makeReq({ origin: "http://127.0.0.1:3000" }, "POST"),
    );
    expect(r.ok).toBe(false);
  });

  test("BUG-FIX: allows https:// loopback origins (TLS-terminator in front)", () => {
    const r = requireRouteAuth(
      makeReq({ origin: "https://localhost:3000" }, "GET"),
    );
    expect(r.ok).toBe(true);
  });

  test("BUG-FIX: allows IPv6 [::1] loopback origin", () => {
    const r = requireRouteAuth(
      makeReq({ origin: "http://[::1]:3000" }, "GET"),
    );
    expect(r.ok).toBe(true);
  });
});

describe("requireRouteAuth — scope-aware cookie gate (Codex adversarial-review #4)", () => {
  // Codex adversarial-review #4: cookies carry a scope. Proxy auto-mint
  // produces scope=r (safe methods only). /api/auth/login produces
  // scope=rw (any method). Mutating routes require scope=rw cookie OR
  // bearer; scope=r cookie hitting a mutating route falls through to the
  // bearer check below.
  let roCookie: string;
  let rwCookie: string;
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-abcdef0123456789";
    delete process.env.OPENCLAW_LOCAL_TRUSTED;
    const ds = require("../dashboard-session");
    roCookie = `${ds.SESSION_COOKIE_NAME}=${ds.computeSessionToken({ scope: ds.SESSION_SCOPE_RO })}`;
    rwCookie = `${ds.SESSION_COOKIE_NAME}=${ds.computeSessionToken({ scope: ds.SESSION_SCOPE_RW })}`;
  });
  afterEach(() => {
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
  });

  test("scope=r cookie + POST WITHOUT Origin REJECTED (proxy-replay vector closed)", () => {
    const r = requireRouteAuth(makeReq({ cookie: roCookie }, "POST"));
    expect(r.ok).toBe(false);
  });

  test("scope=r cookie + POST WITH forged allowlisted Origin still REJECTED", () => {
    const r = requireRouteAuth(
      makeReq({ cookie: roCookie, origin: "http://127.0.0.1:3000" }, "POST"),
    );
    expect(r.ok).toBe(false);
  });

  test("scope=r cookie + POST WITH forged allowlisted Referer still REJECTED", () => {
    const r = requireRouteAuth(
      makeReq({ cookie: roCookie, referer: "http://127.0.0.1:3000/x" }, "POST"),
    );
    expect(r.ok).toBe(false);
  });

  test("scope=r cookie + PUT/PATCH/DELETE REJECTED", () => {
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const r = requireRouteAuth(
        makeReq({ cookie: roCookie, origin: "http://127.0.0.1:3000" }, method),
      );
      expect(r.ok).toBe(false);
    }
  });

  test("scope=r cookie + GET in NON-trusted mode REJECTED (Codex adv #6)", () => {
    // scope=r is trusted-mode-only. A scope=r cookie carried into a
    // non-trusted runtime must not authorize anything — fall through to
    // bearer check. (delete OPENCLAW_LOCAL_TRUSTED in beforeEach so we're
    // in non-trusted mode by default.)
    expect(requireRouteAuth(makeReq({ cookie: roCookie }, "GET")).ok).toBe(false);
    expect(requireRouteAuth(makeReq({ cookie: roCookie }, "HEAD")).ok).toBe(false);
  });

  test("scope=r cookie + GET in TRUSTED mode + allowed Origin ACCEPTED", () => {
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
    expect(
      requireRouteAuth(makeReq({ cookie: roCookie, origin: "http://127.0.0.1:3000" }, "GET")).ok,
    ).toBe(true);
    expect(
      requireRouteAuth(makeReq({ cookie: roCookie, referer: "http://127.0.0.1:3000/" }, "HEAD")).ok,
    ).toBe(true);
  });

  test("Codex adv #7: scope=r cookie + GET in TRUSTED mode WITHOUT Origin/Referer REJECTED", () => {
    // The cookie is harvest-able via curl in trusted mode. The Origin/Referer
    // gate is a forgeable-but-helpful defense-in-depth check that raises the
    // bar for local exfiltration attacks (cron jobs, non-browser scripts).
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
    expect(requireRouteAuth(makeReq({ cookie: roCookie }, "GET")).ok).toBe(false);
    expect(requireRouteAuth(makeReq({ cookie: roCookie }, "HEAD")).ok).toBe(false);
  });

  test("Codex adv #7: scope=r cookie + GET in TRUSTED mode + foreign Origin REJECTED", () => {
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
    expect(
      requireRouteAuth(makeReq({ cookie: roCookie, origin: "http://evil.example" }, "GET")).ok,
    ).toBe(false);
  });

  test("scope=r cookie + POST in TRUSTED mode still REJECTED (mutating gate stays)", () => {
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
    expect(requireRouteAuth(makeReq({ cookie: roCookie }, "POST")).ok).toBe(false);
  });

  test("scope=rw cookie + POST + matching same-host Origin ACCEPTED", () => {
    // The makeReq Request URL is http://127.0.0.1:3000/api/test → Host = 127.0.0.1:3000
    const r = requireRouteAuth(
      makeReq({ cookie: rwCookie, origin: "http://127.0.0.1:3000" }, "POST"),
    );
    expect(r.ok).toBe(true);
  });

  test("scope=rw cookie + PUT/PATCH/DELETE + same-host Origin ACCEPTED", () => {
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const r = requireRouteAuth(
        makeReq({ cookie: rwCookie, origin: "http://127.0.0.1:3000" }, method),
      );
      expect(r.ok).toBe(true);
    }
  });

  test("Codex adv #8: scope=rw cookie + POST + DIFFERENT-port localhost Origin REJECTED", () => {
    // Request URL is http://127.0.0.1:3000 → Host = 127.0.0.1:3000. A page on
    // localhost:18790 trying to POST here with a cookie must be blocked.
    const r = requireRouteAuth(
      makeReq({ cookie: rwCookie, origin: "http://127.0.0.1:18790" }, "POST"),
    );
    expect(r.ok).toBe(false);
  });

  test("Codex adv #8: scope=rw cookie + POST + no Origin/Referer REJECTED", () => {
    const r = requireRouteAuth(makeReq({ cookie: rwCookie }, "POST"));
    expect(r.ok).toBe(false);
  });

  test("Codex adv #8: scope=rw cookie + Referer (no Origin) + matching host ACCEPTED", () => {
    const r = requireRouteAuth(
      makeReq({ cookie: rwCookie, referer: "http://127.0.0.1:3000/" }, "POST"),
    );
    expect(r.ok).toBe(true);
  });

  test("scope=rw cookie + GET/HEAD ACCEPTED", () => {
    expect(requireRouteAuth(makeReq({ cookie: rwCookie }, "GET")).ok).toBe(true);
    expect(requireRouteAuth(makeReq({ cookie: rwCookie }, "HEAD")).ok).toBe(true);
  });

  test("scope=r cookie + bearer + POST ACCEPTED (bearer overrides cookie path)", () => {
    const r = requireRouteAuth(
      makeReq(
        {
          cookie: roCookie,
          authorization: "Bearer test-token-abcdef0123456789",
        },
        "POST",
      ),
    );
    expect(r.ok).toBe(true);
  });

  test("Codex adv #5: legacy v1 cookie + POST REJECTED (downgrade to scope=r)", () => {
    // v1 cookies on origin/main included proxy-auto-minted ones that
    // never required a bearer. Downgrading v1 to scope=r closes the
    // upgrade-window replay vector. Operators re-login to get a v2.rw.
    const ds = require("../dashboard-session");
    const { createHmac, randomBytes } = require("node:crypto");
    const exp = Date.now() + 60_000;
    const nonce = randomBytes(16).toString("hex");
    const payload = `v1.${exp}.${nonce}`;
    const secret = process.env.OPENCLAW_TOKEN!;
    const hmac = createHmac("sha256", secret).update(payload).digest("hex");
    const v1Cookie = `${ds.SESSION_COOKIE_NAME}=${payload}.${hmac}`;
    expect(requireRouteAuth(makeReq({ cookie: v1Cookie }, "POST")).ok).toBe(false);
  });

  test("Codex adv #5+#6+#7: legacy v1 cookie + GET in trusted mode + allowed Origin ACCEPTED", () => {
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
    const ds = require("../dashboard-session");
    const { createHmac, randomBytes } = require("node:crypto");
    const exp = Date.now() + 60_000;
    const nonce = randomBytes(16).toString("hex");
    const payload = `v1.${exp}.${nonce}`;
    const secret = process.env.OPENCLAW_TOKEN!;
    const hmac = createHmac("sha256", secret).update(payload).digest("hex");
    const v1Cookie = `${ds.SESSION_COOKIE_NAME}=${payload}.${hmac}`;
    expect(
      requireRouteAuth(makeReq({ cookie: v1Cookie, origin: "http://127.0.0.1:3000" }, "GET")).ok,
    ).toBe(true);
  });

  test("Codex adv #6: legacy v1 cookie + GET in NON-trusted mode REJECTED", () => {
    const ds = require("../dashboard-session");
    const { createHmac, randomBytes } = require("node:crypto");
    const exp = Date.now() + 60_000;
    const nonce = randomBytes(16).toString("hex");
    const payload = `v1.${exp}.${nonce}`;
    const secret = process.env.OPENCLAW_TOKEN!;
    const hmac = createHmac("sha256", secret).update(payload).digest("hex");
    const v1Cookie = `${ds.SESSION_COOKIE_NAME}=${payload}.${hmac}`;
    expect(requireRouteAuth(makeReq({ cookie: v1Cookie }, "GET")).ok).toBe(false);
  });
});
