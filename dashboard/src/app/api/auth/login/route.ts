import { NextResponse } from "next/server";
import {
  SESSION_SCOPE_RW,
  buildSessionSetCookie,
  requestIsSecure,
} from "@/lib/dashboard-session";
import { constantTimeEqual, getServerToken } from "@/lib/auth-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Exchange a valid bearer token for a scope=rw session cookie. POST with
 * `Authorization: Bearer <OPENCLAW_TOKEN>`. On success: 204 + Set-Cookie
 * scope=rw. The dashboard UI calls this once per session so subsequent
 * fetches authenticate via the cookie without injecting a bearer in JS.
 *
 * Codex adversarial-review #11 (2026-05-11): a brief experiment that
 * allowed unauthenticated login in trusted mode was REVERTED because it
 * let any local non-browser process mint a mutating-capable cookie,
 * undoing every CSRF defense from rounds 1-9. Trusted mode now means:
 * proxy auto-mints scope=r (safe-method only). To get a scope=rw cookie
 * — required for any mutating UI fetch, including in trusted mode — the
 * operator MUST set OPENCLAW_TOKEN and the dashboard UI must invoke this
 * endpoint with the bearer. There is no safe shortcut.
 */
export async function POST(req: Request): Promise<Response> {
  const token = getServerToken();
  if (!token || token.length < 16) {
    return NextResponse.json(
      { error: "OPENCLAW_TOKEN not configured on server" },
      { status: 503 },
    );
  }
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") || "");
  if (!m) {
    return NextResponse.json(
      { error: "Authorization: Bearer required" },
      { status: 401 },
    );
  }
  if (!constantTimeEqual(m[1].trim(), token)) {
    return NextResponse.json({ error: "invalid bearer token" }, { status: 401 });
  }
  const res = new NextResponse(null, { status: 204 });
  // BUG_AUDIT #006: when the request came over HTTPS (direct or
  // x-forwarded-proto from a TLS terminator), tag the session
  // cookie with `Secure` so the browser refuses to send it over a
  // downgraded HTTP request. Plain-HTTP local dev keeps Secure off
  // — `requestIsSecure` returns false there.
  res.headers.append(
    "Set-Cookie",
    buildSessionSetCookie({
      secure: requestIsSecure(req),
      scope: SESSION_SCOPE_RW,
    }),
  );
  return res;
}
