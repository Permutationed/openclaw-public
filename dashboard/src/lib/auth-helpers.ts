import { createHmac, timingSafeEqual } from "node:crypto";
import { env, getOpenclawToken } from "@/lib/env";

/**
 * Resolved server token. Prefers process.env (for hot-reload friendliness),
 * then the lazy keychain-aware resolver, then the boot-time env snapshot.
 * Returns "" when no token is configured anywhere.
 */
export function getServerToken(): string {
  return process.env.OPENCLAW_TOKEN || getOpenclawToken() || env.OPENCLAW_TOKEN;
}

/**
 * `OPENCLAW_LOCAL_TRUSTED` opt-in. True when explicitly set to a truthy
 * value; otherwise false. Pages/routes that gate on this expect the
 * operator to have made an explicit choice — no smart defaults.
 */
export function localTrustedMode(): boolean {
  const v = (process.env.OPENCLAW_LOCAL_TRUSTED ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/**
 * Constant-time string compare. Use for any secret comparison
 * (bearer tokens, session cookies, registration secrets).
 *
 * BUG_AUDIT #136: previously the function short-circuited on a length
 * mismatch (`if (a.length !== b.length) return false`). An adversary who
 * can time the response can therefore distinguish "wrong length" from
 * "right length, wrong bytes" and learn the token length. Real-world
 * exploit cost is high (the timing leak is sub-microsecond in V8 and
 * masked by IO jitter), but defense in depth is cheap: HMAC both inputs
 * to a fixed-length digest and compare those — both branches now run
 * the same crypto and process the same byte count.
 */
// Stable per-process key for the equalization HMAC. The actual value is
// never used to prove anything — it's just a keyed transformation that
// equalizes input lengths before timingSafeEqual.
const EQUALIZE_KEY = "openclaw-constant-time-equalize-v1";

export function constantTimeEqual(a: string, b: string): boolean {
  // HMAC both inputs to a 32-byte digest. Any input length collapses
  // into the same digest size, so the length-mismatch fast path is
  // gone and the work is independent of input length.
  let da: Buffer;
  let db: Buffer;
  try {
    da = createHmac("sha256", EQUALIZE_KEY).update(a, "utf8").digest();
    db = createHmac("sha256", EQUALIZE_KEY).update(b, "utf8").digest();
  } catch {
    return false;
  }
  if (!timingSafeEqual(da, db)) return false;
  // Defensive: the hash collision space is 2^-256 — for all practical
  // purposes a digest match means the inputs match. Re-confirm with a
  // direct compare so a future swap of the equalize-HMAC for a weaker
  // primitive doesn't downgrade us to "indistinguishable hashes".
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch {
    return false;
  }
}
