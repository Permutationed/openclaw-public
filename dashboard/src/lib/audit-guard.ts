import { getOpenclawToken } from "@/lib/env";
import { constantTimeEqual } from "@/lib/auth-helpers";

/**
 * Decide whether a /api/health request should append a GATEWAY_HEALTH audit
 * row. The audit-write side-effect is gated three ways:
 *
 * 1. The Referer URL must be either the legacy `/audit` page or the
 *    consolidated `/history` events surface (default tab or `?tab=events`).
 * 2. The Referer must point at the dashboard's own host (loopback only) —
 *    Referer is caller-controlled and a public referer should never trigger
 *    a side-effect.
 * 3. The request must carry a bearer token matching the openclaw token so a
 *    cross-origin browser request riding the user's session cookie can't
 *    fire the side-effect on its own.
 *
 * Exported so the unit test can exercise the live function instead of an
 * inlined copy. Imported by `app/api/health/route.ts`.
 */
export function shouldAuditHealth(req: Request): boolean {
  const referer = req.headers.get("referer");
  if (!referer) return false;
  let refUrl: URL;
  try {
    refUrl = new URL(referer);
  } catch {
    return false;
  }

  // Pathway must be the audit-events surface — legacy `/audit` or
  // consolidated `/history` (default tab or `?tab=events`).
  const path = refUrl.pathname;
  let isAuditSurface = false;
  if (path.startsWith("/audit")) {
    isAuditSurface = true;
  } else if (path === "/history" || path.startsWith("/history/")) {
    const tab = refUrl.searchParams.get("tab");
    isAuditSurface = tab === null || tab === "events";
  }
  if (!isAuditSurface) return false;

  // Loopback only: a public referer (e.g. an attacker-served page) must
  // never trigger the audit-write side-effect.
  // BUG_AUDIT #050 — dashboards served at http://[::1]:18790 (IPv6
  // loopback) silently dropped audit rows because only IPv4 loopback
  // hostnames were allowed. URL.hostname returns "[::1]" (brackets
  // preserved) on Node/Bun for bracketed IPv6 literals; we accept both
  // the bracketed and bare forms defensively in case a different parser
  // strips the brackets in front of us.
  const allowedHosts = new Set([
    "localhost",
    "127.0.0.1",
    "::1",
    "[::1]",
  ]);
  if (!allowedHosts.has(refUrl.hostname)) return false;

  // Bearer-token gate: even with a loopback referer, require an explicit
  // auth token so a cross-origin POST riding session credentials can't
  // bypass the gate.
  // BUG_AUDIT #127 — use the lazy keychain resolver instead of reading
  // process.env.OPENCLAW_TOKEN directly. Setups that store the token only
  // in the macOS keychain (the recommended path) had `process.env.OPENCLAW_TOKEN`
  // unset, so this guard always returned false and audit rows for the
  // health page were silently dropped.
  const auth = req.headers.get("authorization") || "";
  const expected = getOpenclawToken();
  if (!auth.startsWith("Bearer ") || !expected) return false;
  const supplied = auth.slice(7).trim();
  // BUG_AUDIT #137: previously this was a `===` after a length check —
  // both branches leaked info about the token length and contents to a
  // motivated timing attacker. Reuse the shared constant-time helper
  // (which itself was hardened for #136 to equalize input lengths).
  return constantTimeEqual(supplied, expected);
}
