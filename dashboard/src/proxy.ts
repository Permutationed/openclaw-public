import { NextResponse, type NextRequest } from "next/server";
import {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SEC,
  SESSION_SCOPE_RO,
  computeSessionToken,
  verifySessionTokenWithScope,
} from "@/lib/dashboard-session";
import { localTrustedMode } from "@/lib/auth-helpers";

/**
 * Next 16 proxy. Mints a read-only dashboard session cookie on first page
 * load in `OPENCLAW_LOCAL_TRUSTED=true` mode so the UI can browse pages
 * and call GET APIs without a manual login step.
 *
 * Codex adversarial-review #4 (2026-05-11): the auto-minted cookie carries
 * scope=r (read-only). It does NOT authorize POST/PUT/PATCH/DELETE — that
 * still requires a bearer-issued cookie from `/api/auth/login` (scope=rw)
 * or a bearer token. A local non-browser process can still harvest this
 * cookie, but it can only use it for safe methods, which is exactly what
 * trusted mode was supposed to grant in the first place.
 *
 * Production deploys (no `OPENCLAW_LOCAL_TRUSTED`) require the UI to
 * POST `/api/auth/login` with a bearer to obtain a scope=rw cookie.
 */
export function proxy(req: NextRequest): NextResponse {
  const res = NextResponse.next();
  if (!localTrustedMode()) return res;
  const existing = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  // If we already have a valid v2 cookie of ANY scope, leave it alone —
  // don't downgrade a logged-in rw cookie to ro on a page navigation.
  // BUT v1 (legacy) cookies must be force-rotated to v2.ro because v1
  // includes cookies the previous proxy minted unauthenticated. We can't
  // tell which v1 cookies were bearer-authed from which were proxy-auto-
  // minted, so we treat all v1 as proxy-auto-mint and rotate. Operators
  // re-login via /api/auth/login to get a fresh v2.rw cookie.
  if (existing) {
    const scope = verifySessionTokenWithScope(existing);
    if (scope !== null) {
      const isV2 = existing.split(".").length === 5;
      if (isV2) return res;
      // v1 → fall through to mint a fresh v2.ro below.
    }
  }
  res.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: computeSessionToken({ scope: SESSION_SCOPE_RO }),
    httpOnly: true,
    sameSite: "strict",
    maxAge: SESSION_MAX_AGE_SEC,
    path: "/",
  });
  return res;
}

export const config = {
  matcher: [
    "/((?!api/|_next/|favicon.ico|.*\\.png$|.*\\.svg$|.*\\.css$|.*\\.js$).*)",
  ],
};
