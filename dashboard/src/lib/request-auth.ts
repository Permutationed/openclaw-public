import { NextResponse } from "next/server";
import {
  SESSION_SCOPE_RW,
  readSessionCookieFromRequest,
  verifySessionTokenWithScope,
} from "@/lib/dashboard-session";
import {
  constantTimeEqual,
  getServerToken,
  localTrustedMode,
} from "@/lib/auth-helpers";

/**
 * Inbound auth gate. Accepts a valid bearer token, a valid session cookie,
 * or — when `OPENCLAW_LOCAL_TRUSTED=true` — a same-origin GET/HEAD request.
 * Mutating methods always require either bearer or cookie. Returns null on
 * allow, a NextResponse otherwise.
 */
export function requireAuth(req: Request): Response | null {
  // Try the session cookie BEFORE the OPENCLAW_TOKEN check. Local users
  // who logged in once via the dashboard have a valid session cookie even
  // if the OPENCLAW_TOKEN env hasn't been set on the server (e.g. a fresh
  // install before the operator runs `openclaw setup-auth`). Previously
  // we 503'd those users immediately, locking them out of their own UI.
  const cookieScope = verifySessionTokenWithScope(readSessionCookieFromRequest(req));
  if (cookieScope !== null) {
    // Codex adversarial-review #4 + #6 + #7 (2026-05-11): scope-aware
    // cookie auth. scope=rw cookies are bearer-authed via /api/auth/login.
    // scope=r cookies are auto-minted by proxy.ts in trusted mode and
    // authorize safe methods ONLY while trusted mode is active AND only
    // when the request shows browser-context evidence (Origin/Referer in
    // same-host). Origin is forgeable from local non-browser callers, but
    // requiring it raises the bar — combined with cookie+method gates
    // it's defense-in-depth against curl-from-cron-style exfiltration.
    const isMutating = MUTATING.has(req.method.toUpperCase());
    // Strict same-host check: requires Origin OR Referer header to be
    // present AND on same host. Unlike originHostMatchesRequest, this
    // does NOT auto-pass non-mutating methods.
    const hasBrowserContext = strictSameHost(req);
    const cookieAcceptable =
      cookieScope === SESSION_SCOPE_RW ||
      (cookieScope === "r" && localTrustedMode() && !isMutating && hasBrowserContext);
    if (cookieAcceptable) {
      // BUG_AUDIT #004: session cookies are auto-attached by the browser on
      // cross-origin requests too (the `SameSite=Strict` flag is a defense in
      // depth, but ANY caller — including non-browser scripts — can mint a
      // forged `Cookie:` header). Gate mutating methods on an Origin/Referer
      // host match before we honor the cookie, so attacker pages can't drive
      // POST/PUT/PATCH/DELETE through a victim's open dashboard tab.
      if (!originHostMatchesRequest(req)) {
        return NextResponse.json(
          { error: "cross-origin request rejected" },
          { status: 403 },
        );
      }
      return jsonContentTypeOrNull(req);
    }
    // Otherwise fall through to the bearer check below.
  }

  const token = getServerToken();
  if (!token || token.length < 16) {
    return NextResponse.json(
      { error: "OPENCLAW_TOKEN not configured on server" },
      { status: 503 },
    );
  }

  const match = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") || "");
  if (match && constantTimeEqual(match[1].trim(), token)) {
    return jsonContentTypeOrNull(req);
  }

  // Codex adversarial-review #9 (2026-05-11): the legacy trusted-mode
  // Sec-Fetch-Site fallback for GET/HEAD was forgeable from non-browser
  // local callers. A scope=r GET that hit the strict-same-host gate above
  // and got rejected would then walk into this branch, set
  // `Sec-Fetch-Site: same-origin` in its curl invocation, and pass. Same
  // gate as the scope=r cookie path: require a real same-host Origin or
  // Referer in addition to trusted-mode.
  if (localTrustedMode() && (req.method === "GET" || req.method === "HEAD")) {
    if (strictSameHost(req)) {
      return null;
    }
  }

  return NextResponse.json({ error: "unauthorized" }, { status: 401 });
}

function jsonContentTypeOrNull(req: Request): Response | null {
  if (req.method === "GET" || req.method === "HEAD") return null;
  const ct = (req.headers.get("content-type") || "").toLowerCase();
  if (!ct.startsWith("application/json")) {
    return NextResponse.json(
      { error: "content-type must be application/json" },
      { status: 415 },
    );
  }
  return null;
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * BUG_AUDIT #004 helper: returns true when the request is safe (non-mutating)
 * or when its Origin/Referer host matches the request `Host:` header.
 *
 * The Origin header is set by browsers on every mutating cross-origin fetch
 * and cannot be forged from JS in a victim's tab, so a same-origin match
 * defends the cookie-auth path against CSRF without breaking legitimate
 * dashboard XHR/fetch calls. We fall back to Referer when Origin is absent
 * (rare on modern browsers but still a valid signal). A mutating request
 * with neither header is rejected — browsers always send one or the other
 * on POST, so the only callers that hit this are non-browser scripts that
 * should be using the bearer-token path anyway.
 */
/**
 * Strict same-host check: returns true ONLY if the request has a present
 * Origin or Referer header AND that header's host matches the request Host
 * header. Unlike `originHostMatchesRequest`, this does NOT auto-pass
 * non-mutating methods — every caller must show explicit browser-context
 * evidence. Used by the scope=r cookie acceptance path (Codex adv #7).
 */
function strictSameHost(req: Request): boolean {
  const origin = req.headers.get("origin");
  const referer = req.headers.get("referer");
  const host = req.headers.get("host");
  if (!host) return false;
  if (origin) {
    try { return new URL(origin).host === host; } catch { return false; }
  }
  if (referer) {
    try { return new URL(referer).host === host; } catch { return false; }
  }
  return false;
}

function originHostMatchesRequest(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (!MUTATING.has(method)) return true;
  const origin = req.headers.get("origin");
  const referer = req.headers.get("referer");
  const host = req.headers.get("host");
  if (!host) return false;
  if (origin) {
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }
  if (referer) {
    try {
      return new URL(referer).host === host;
    } catch {
      return false;
    }
  }
  // No Origin AND no Referer on a mutating request — reject.
  return false;
}
