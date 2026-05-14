import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { checkLoggedInX, isXProfileBootstrapped } from "@/lib/x/playwright-driver-x";
import { requireRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/channels/x/login-status
 *
 * Reports whether the persistent X browser profile exists and currently has
 * a usable session. Slow on cold cache (~2s — opens Chromium and navigates
 * to /home), so callers should not poll this faster than every few seconds.
 *
 * Response:
 *   {
 *     configured: boolean,    // profile dir exists at all
 *     loggedIn: boolean,      // /home reachable without /login redirect
 *     checkedAt: ISOString,
 *     reason?: string,        // present when !loggedIn (final URL, error, …)
 *   }
 */
export async function GET(req: Request) {
  // Browser-driven (XPageClient login indicator): same-origin Origin is
  // the right CSRF defense.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const configured = await isXProfileBootstrapped();
  if (!configured) {
    return NextResponse.json({
      configured: false,
      loggedIn: false,
      checkedAt: new Date().toISOString(),
      reason: "profile not bootstrapped — run `bun scripts/login-x.ts`",
    });
  }
  const r = await checkLoggedInX();
  return NextResponse.json({
    configured: true,
    loggedIn: r.loggedIn,
    checkedAt: r.checkedAt,
    reason: r.reason,
  });
}
