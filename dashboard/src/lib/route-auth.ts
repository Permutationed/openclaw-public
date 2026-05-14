/**
 * Local-only authorization guard for mutating dashboard routes.
 *
 * The OpenClaw dashboard is a localhost orchestrator. Mutating routes (start
 * outbound, send Telegram, run claude/codex/git/cron, set cooldown, upload
 * targets, decide approvals) must not be reachable by arbitrary processes —
 * any LAN host or local malware should not be able to drive the user's
 * desktop or hit external APIs through these endpoints.
 *
 * The Origin / Referer / Sec-Fetch-Site headers are forgeable from any local
 * non-browser client, so they are NOT used as authentication. They are kept
 * only as a CSRF context check (origin allowlist) when present.
 *
 * Auth precedence (in order):
 *   1. `Authorization: Bearer <OPENCLAW_TOKEN>` — required for ALL non-GET
 *      requests, regardless of Origin.
 *   2. Dashboard `openclaw_session` cookie (HttpOnly + SameSite=Strict + HMAC
 *      of a server-only secret) — accepted for any method. Issued by the
 *      dashboard UI on page load via `dashboard-session.ts`.
 *   3. For GET requests with allowed Origin/Referer: bearer token still
 *      required UNLESS `OPENCLAW_LOCAL_TRUSTED=true` is set in the env
 *      (legacy mode for unattended local dev — explicitly opt-in).
 *
 * If `OPENCLAW_TOKEN` is unset:
 *   - With `OPENCLAW_LOCAL_TRUSTED=true`: same-origin GET/HEAD requests pass.
 *   - Otherwise: every request requires the session cookie or fails closed.
 */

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
import { env } from "@/lib/env";

// Loopback origins. Browsers normalize the host portion, so we explicitly
// list http+https for each loopback identity (localhost, 127.0.0.1, [::1])
// at both port 3000 (Next dev default) and the configured PORT (default
// 18790). A TLS-terminator in front of the dashboard hands us https origins
// — accept those too rather than 403'ing every browser request.
function buildAllowedOrigins(): Set<string> {
  const out = new Set<string>();
  const hosts = ["localhost", "127.0.0.1", "[::1]"];
  const ports = new Set<number | string>([3000, env.PORT]);
  for (const host of hosts) {
    for (const port of ports) {
      out.add(`http://${host}:${port}`);
      out.add(`https://${host}:${port}`);
    }
  }
  return out;
}

const ALLOWED_ORIGINS = buildAllowedOrigins();

function originFromReferer(req: Request): string | null {
  const referer = req.headers.get("referer");
  if (!referer) return null;
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function isMutatingMethod(req: Request): boolean {
  return MUTATING_METHODS.has((req.method || "GET").toUpperCase());
}

/**
 * Browser-context evidence: request has an allowed Origin OR allowed Referer.
 * Used by the no-bearer trusted-mode GET path AND the scope=r cookie path.
 * Forgeable from non-browser callers — this is a defense-in-depth check,
 * not a primary authenticator.
 */
function requestHasAllowedBrowserContext(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin && ALLOWED_ORIGINS.has(origin)) return true;
  const refererOrigin = originFromReferer(req);
  if (refererOrigin && ALLOWED_ORIGINS.has(refererOrigin)) return true;
  return false;
}

/**
 * Strict same-host check for mutating cookie-auth requests (Codex adv #8):
 * a page served from `http://127.0.0.1:3000` can normally POST credentialed
 * to `http://127.0.0.1:18790` because the cookie's Domain is `127.0.0.1`
 * (no port binding) and the allowlist contains both ports. Require Origin
 * (or Referer) host to EXACTLY match the request `Host` header so a
 * different-port localhost page can't drive mutating routes via a victim
 * session.
 *
 * Returns false ONLY for mutating methods with mismatched same-host. Safe
 * methods always pass (the scope=r path has its own browser-context gate).
 */
function originHostMatchesRequestHost(req: Request): boolean {
  if (!isMutatingMethod(req)) return true;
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
  // Mutating request with no Origin and no Referer — reject.
  return false;
}

export interface AuthFailure {
  ok: false;
  response: ReturnType<typeof NextResponse.json>;
}

export interface AuthSuccess { ok: true }

export type AuthResult = AuthSuccess | AuthFailure;

/** Wrap a route handler so the auth check runs first; rejection short-circuits to the guard's response. */
export function withRouteAuth<TCtx = unknown>(
  handler: (req: Request, ctx: TCtx) => Promise<Response> | Response,
): (req: Request, ctx: TCtx) => Promise<Response> {
  return async (req, ctx) => {
    const guard = requireRouteAuth(req);
    if (!guard.ok) return guard.response;
    return handler(req, ctx);
  };
}

/** `{ ok: true }` on success, `{ ok: false, response }` on rejection — caller should `return result.response`. */
export function requireRouteAuth(req: Request): AuthResult {
  const origin = req.headers.get("origin");

  // CSRF defense: a present Origin header MUST match the allowlist.
  // (A request with no Origin is either non-browser or same-origin GET.)
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "origin not allowed" },
        { status: 403 },
      ),
    };
  }

  // Accept the dashboard session cookie as a valid credential.
  //
  // Codex adversarial-review #4 + #6 + #7 (2026-05-11): the cookie carries
  // a scope claim. `scope=rw` cookies are minted only by `/api/auth/login`
  // (bearer-required) and authorize any method. `scope=r` cookies are
  // auto-minted by `proxy.ts` in trusted mode on unauthenticated page
  // loads — they authorize safe methods ONLY, ONLY when trusted mode is
  // still active, AND ONLY when the request shows browser-context evidence
  // (allowed Origin OR allowed Referer). The browser-context gate is the
  // same one the no-bearer trusted-mode GET path uses below; without it,
  // a local non-browser process could harvest the cookie via curl and
  // exfiltrate file/audit/sessions APIs.
  const sessionCookie = readSessionCookieFromRequest(req);
  const cookieScope = verifySessionTokenWithScope(sessionCookie);
  if (cookieScope !== null) {
    if (cookieScope === SESSION_SCOPE_RW) {
      // Mutating + cookie auth requires Origin/Referer to strictly match
      // request Host (port-included). Otherwise a localhost page on a
      // different port could drive mutating routes via a victim's cookie.
      if (!originHostMatchesRequestHost(req)) {
        return {
          ok: false,
          response: NextResponse.json(
            { error: "cookie-auth mutating request requires same-host Origin/Referer" },
            { status: 403 },
          ),
        };
      }
      return { ok: true };
    }
    // scope=r — trusted-mode safe-method only, AND requires browser context.
    if (
      localTrustedMode() &&
      !isMutatingMethod(req) &&
      requestHasAllowedBrowserContext(req)
    ) {
      return { ok: true };
    }
    // Otherwise fall through to the bearer check below.
  }

  const auth = req.headers.get("authorization");
  const expected = getServerToken();
  if (auth) {
    if (!expected) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: "OPENCLAW_TOKEN not configured on server" },
          { status: 503 },
        ),
      };
    }
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (!m || !constantTimeEqual(m[1].trim(), expected)) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: "invalid bearer token" },
          { status: 401 },
        ),
      };
    }
    return { ok: true };
  }

  // No bearer token. Only allowed under explicit local-trusted opt-in
  // AND a same-origin browser context (Origin or Referer header from an
  // allowed origin). This preserves the dev workflow of clicking around
  // the dashboard at localhost without wiring a token, while closing the
  // forged-Origin bypass for attentive deployments.
  if (!localTrustedMode()) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error:
            "auth required: set Authorization: Bearer header, or set OPENCLAW_LOCAL_TRUSTED=true for unattended local mode",
        },
        { status: 401 },
      ),
    };
  }

  // Local-trusted mode. Even in trusted mode, restrict the no-bearer pass to
  // safe (read-only) methods. Mutating methods always require a bearer —
  // Origin/Referer alone is forgeable by local non-browser processes, so
  // allowing POSTs would let a local attacker drive cron, permission,
  // outbound, etc. with just a forged header.
  const method = (req.method || "GET").toUpperCase();
  const isSafeMethod = method === "GET" || method === "HEAD";
  if (!isSafeMethod) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error:
            "trusted mode allows GET/HEAD only without bearer; mutating methods require Authorization: Bearer",
        },
        { status: 401 },
      ),
    };
  }

  // Local-trusted mode: require some browser-context evidence.
  if (origin && ALLOWED_ORIGINS.has(origin)) return { ok: true };
  const refererOrigin = originFromReferer(req);
  if (refererOrigin && ALLOWED_ORIGINS.has(refererOrigin)) return { ok: true };

  // Even in local-trusted mode, no-context requests are rejected.
  return {
    ok: false,
    response: NextResponse.json(
      { error: "auth required (Origin or bearer token)" },
      { status: 401 },
    ),
  };
}
