import { createHmac, randomBytes } from "node:crypto";
import { constantTimeEqual, getServerToken } from "@/lib/auth-helpers";

/**
 * Browser-session cookie auth for the dashboard. Codex review #5 finding:
 * tightening route-auth without a UI auth path stranded existing same-origin
 * POSTs. This module gives the dashboard's UI a credential that:
 *
 *   - is HttpOnly (cannot be read by JS / browser extensions),
 *   - is SameSite=Strict (browser refuses to send cross-origin),
 *   - cannot be forged by another local non-browser process (it's an HMAC
 *     of a server-only secret),
 *   - is set by the server when the user loads any dashboard page (no
 *     manual login step in dev mode),
 *   - is accepted by `route-auth.ts` for ANY method, including mutating.
 *
 * Forged-Origin attack still closed: a non-browser process can forge
 * `Origin` and `Cookie` headers, but it cannot guess the HMAC value
 * because the server secret is either `OPENCLAW_TOKEN` (operator-supplied)
 * or a random 32-byte per-process nonce that was never written to disk.
 */

export const SESSION_COOKIE_NAME = "openclaw_session";
const SESSION_VERSION_LABEL = "openclaw-session-v1";
export const SESSION_MAX_AGE_SEC = 24 * 60 * 60;

/**
 * Codex adversarial-review #4 (2026-05-11): cookie scope.
 *
 * - `rw` (read-write): authorizes any method including POST/PUT/PATCH/DELETE.
 *   Issued ONLY by `/api/auth/login` (which requires bearer auth).
 * - `r` (read-only): authorizes GET/HEAD only. Issued by `proxy.ts` on
 *   unauthenticated page loads in `OPENCLAW_LOCAL_TRUSTED=true` mode so
 *   the dashboard UI can browse without a manual login step.
 *
 * Legacy v1 cookies (no scope field) are treated as `rw` so existing
 * logged-in sessions don't break on upgrade.
 */
export const SESSION_SCOPE_RO = "r" as const;
export const SESSION_SCOPE_RW = "rw" as const;
export type SessionScope = typeof SESSION_SCOPE_RO | typeof SESSION_SCOPE_RW;

let processSecret: string | null = null;

/**
 * Resolve the secret used to sign session cookies. Prefer `OPENCLAW_TOKEN`
 * (so cookies issued by one process are valid in another with the same
 * configured token). Fall back to a per-process random nonce when no token
 * is set — this still works for single-process dev mode.
 */
function getSessionSecret(): string {
  const token = getServerToken();
  if (token && token.length >= 16) return token;
  if (!processSecret) {
    processSecret = randomBytes(32).toString("hex");
  }
  return processSecret;
}

/**
 * D#5: signed cookie format — `v1.<expMs>.<nonceHex>.<hmac>`.
 *
 * - `v1` namespaces the format so future changes can reject older issues.
 * - `<expMs>` is a millisecond-since-epoch expiry; the verify path REJECTS
 *   any cookie past expiry, closing the indefinite-replay attack of the
 *   pre-fix static-HMAC format.
 * - `<nonceHex>` is 16 random bytes (32 hex) per cookie, so two cookies
 *   issued back-to-back differ — defeats trivial replay-by-capture and
 *   gives some signal about cookie reuse in logs.
 * - `<hmac>` covers `v1.<expMs>.<nonceHex>` so any tampered field
 *   invalidates the signature.
 */
const SESSION_PREFIX_V1 = "v1";
const SESSION_PREFIX_V2 = "v2";

export interface ComputeSessionTokenOptions {
  maxAgeSec?: number;
  scope?: SessionScope;
}

/**
 * Mint a session cookie value.
 *
 * - Default scope=rw for backward compatibility (existing callers like
 *   `/api/auth/login` get full-power cookies).
 * - Callers that should NOT authorize mutating methods pass `scope: "r"`
 *   (currently only `proxy.ts` in OPENCLAW_LOCAL_TRUSTED mode).
 *
 * Cookie format v2: `v2.<scope>.<expMs>.<nonceHex>.<hmac>`.
 */
export function computeSessionToken(
  opts: ComputeSessionTokenOptions | number = {},
): string {
  // Legacy positional arg: computeSessionToken(maxAgeSec) — preserve so
  // existing callers don't break.
  const normalized: ComputeSessionTokenOptions =
    typeof opts === "number" ? { maxAgeSec: opts } : opts;
  const maxAgeSec = normalized.maxAgeSec ?? SESSION_MAX_AGE_SEC;
  const scope = normalized.scope ?? SESSION_SCOPE_RW;
  const exp = Date.now() + maxAgeSec * 1000;
  const nonce = randomBytes(16).toString("hex");
  const payload = `${SESSION_PREFIX_V2}.${scope}.${exp}.${nonce}`;
  const hmac = createHmac("sha256", getSessionSecret()).update(payload).digest("hex");
  return `${payload}.${hmac}`;
}

/**
 * Verify and return the cookie's scope, or null if invalid/expired/tampered.
 *
 * Accepts both v1 (legacy) and v2 (with explicit scope) formats.
 *
 * Codex adversarial-review #5 (2026-05-11): v1 is downgraded to scope=r.
 * The previous v1-is-rw treatment was unsafe: in origin/main, proxy.ts
 * auto-minted v1 cookies in trusted mode on every page load (no bearer),
 * so existing v1 cookies in operator browsers cannot be assumed to have
 * been bearer-authed. Treating v1 as r closes the upgrade-window replay
 * vector. Operators must re-login via /api/auth/login to obtain a v2
 * scope=rw cookie.
 */
export function verifySessionTokenWithScope(
  candidate: string | null | undefined,
): SessionScope | null {
  if (!candidate || typeof candidate !== "string") return null;
  const parts = candidate.split(".");
  if (parts.length === 4) {
    // Legacy v1: v1.<exp>.<nonce>.<hmac> — downgraded to r.
    const [version, expStr, nonce, hmac] = parts;
    if (version !== SESSION_PREFIX_V1) return null;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || Date.now() >= exp) return null;
    const payload = `${SESSION_PREFIX_V1}.${expStr}.${nonce}`;
    const expected = createHmac("sha256", getSessionSecret()).update(payload).digest("hex");
    if (!constantTimeEqual(hmac, expected)) return null;
    return SESSION_SCOPE_RO;
  }
  if (parts.length === 5) {
    // v2: v2.<scope>.<exp>.<nonce>.<hmac>
    const [version, scope, expStr, nonce, hmac] = parts;
    if (version !== SESSION_PREFIX_V2) return null;
    if (scope !== SESSION_SCOPE_RO && scope !== SESSION_SCOPE_RW) return null;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || Date.now() >= exp) return null;
    const payload = `${SESSION_PREFIX_V2}.${scope}.${expStr}.${nonce}`;
    const expected = createHmac("sha256", getSessionSecret()).update(payload).digest("hex");
    if (!constantTimeEqual(hmac, expected)) return null;
    return scope as SessionScope;
  }
  return null;
}

/**
 * Backward-compatible boolean verifier. Returns true on any valid cookie
 * (v1 or v2 of any scope). Callers that need to gate on scope should use
 * `verifySessionTokenWithScope` instead.
 */
export function verifySessionToken(candidate: string | null | undefined): boolean {
  return verifySessionTokenWithScope(candidate) !== null;
}

/**
 * Build the Set-Cookie header value the server should set on dashboard
 * page responses to give the browser a session credential.
 *
 * D#5: callers should pass `secure: true` when the request was over
 * HTTPS so the cookie carries the `Secure` flag (block downgrade
 * attacks on TLS deployments). Plain HTTP local dev keeps Secure off.
 */
export interface BuildSessionSetCookieOptions {
  secure?: boolean;
  maxAgeSec?: number;
  scope?: SessionScope;
}

export function buildSessionSetCookie(
  opts: BuildSessionSetCookieOptions = {},
): string {
  const maxAgeSec = opts.maxAgeSec ?? SESSION_MAX_AGE_SEC;
  const scope = opts.scope ?? SESSION_SCOPE_RW;
  const value = computeSessionToken({ maxAgeSec, scope });
  const parts = [
    `${SESSION_COOKIE_NAME}=${value}`,
    `Path=/`,
    `HttpOnly`,
    `SameSite=Strict`,
    `Max-Age=${maxAgeSec}`,
  ];
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * D#5: returns true when the request was made over HTTPS. We check the
 * URL scheme first (handles direct https://) and then — only when the
 * operator has explicitly opted in — the `x-forwarded-proto` header
 * (handles requests behind a TLS-terminating proxy). Callers should
 * use this to decide whether to add `Secure` to the issued cookie.
 *
 * BUG_AUDIT #051 — previously this trusted x-forwarded-proto from any
 * client, so a direct HTTP caller could spoof `x-forwarded-proto: https`
 * and force the dashboard to mint a Secure cookie that browsers then
 * discarded over plain HTTP — breaking login on local dashboards. The
 * forwarded-proto path now requires OPENCLAW_TRUST_FORWARDED_PROTO=true,
 * which deployments with a real TLS-terminating proxy can set.
 */
export function requestIsSecure(req: Request): boolean {
  try {
    const url = new URL(req.url);
    if (url.protocol === "https:") return true;
  } catch {
    /* fall through */
  }
  // Only trust X-Forwarded-Proto when the operator has explicitly told us
  // a TLS-terminating proxy is in front of us. Otherwise a direct HTTP
  // caller could spoof the header and force-set Secure cookies that
  // browsers then discard, breaking login.
  if (process.env.OPENCLAW_TRUST_FORWARDED_PROTO === "true") {
    const xfp = req.headers.get("x-forwarded-proto");
    if (xfp && xfp.toLowerCase().split(",")[0]?.trim() === "https") return true;
  }
  return false;
}

/**
 * Read the session cookie value from a Request. Returns null if the cookie
 * is missing or malformed.
 */
export function readSessionCookieFromRequest(req: Request): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  const parts = header.split(/;\s*/);
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name === SESSION_COOKIE_NAME) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

/**
 * Test-only: reset the in-process secret so a fresh module-level state
 * applies. Production code should not call this.
 */
export function __resetProcessSecretForTests(): void {
  processSecret = null;
}
