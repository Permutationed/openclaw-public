/**
 * minimal in-process rate limiter for expensive LLM/subprocess
 * routes. Token-bucket per key (the dashboard is single-process; multi-
 * process deploys would need an external store). Returns `null` when the
 * caller is within budget, or the number of seconds until next slot.
 */
import { createHash } from "node:crypto";

interface Bucket {
  tokens: number;
  lastRefillMs: number;
  /**
   * BUG_AUDIT #052: track most-recent activity (independent of refill)
   * so the sweeper can evict buckets that haven't been touched in a
   * long time. `lastRefillMs` alone isn't enough because it's only
   * updated when `elapsed > 0`.
   */
  lastTouchedMs: number;
}

const BUCKETS = new Map<string, Bucket>();

/**
 * BUG_AUDIT #052: bound BUCKETS heap usage by evicting idle entries.
 * Without this, a loop over unique keys (e.g. per-slug campaign-review
 * actions) leaks one bucket per key for the lifetime of the process.
 *
 * - TTL_MS: a bucket idle for more than this is considered cold and is
 *   safe to drop. Any subsequent caller is treated as a fresh principal,
 *   which is the same semantics they'd get from a process restart.
 * - SWEEP_INTERVAL_MS: cap on how often the sweep runs so hot paths
 *   don't iterate the whole Map on every call.
 */
const TTL_MS = 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;
let lastSweepMs = 0;

function sweepExpired(now: number): void {
  if (now - lastSweepMs < SWEEP_INTERVAL_MS) return;
  lastSweepMs = now;
  for (const [key, bucket] of BUCKETS) {
    if (now - bucket.lastTouchedMs > TTL_MS) {
      BUCKETS.delete(key);
    }
  }
}

/**
 * BUG_AUDIT #064: callers used to build rate-limit keys by appending the
 * raw `Authorization` / `Cookie` header value. Bearer tokens and session
 * cookies then sat in the in-process Map indefinitely (heap-resident
 * secret) and showed up in any heap dump. `principalKeyFromRequest`
 * derives a stable, short, *hashed* identifier that's safe to use as a
 * key — the cleartext secret never enters the bucket map.
 *
 * The hash is salted with a per-process random nonce so two processes
 * sharing a heap dump can't lookup-table hashes back to their secrets.
 * Callers that previously did:
 *
 *   const rlKey = "draft:" + (req.headers.get("authorization") ?? "anon");
 *
 * now do:
 *
 *   const rlKey = "draft:" + principalKeyFromRequest(req);
 */
import { randomBytes } from "node:crypto";
const RL_HASH_SALT = randomBytes(16).toString("hex");

export function principalKeyFromRequest(req: Request): string {
  const auth = req.headers.get("authorization") || "";
  const cookie = req.headers.get("cookie") || "";
  // Prefer authorization if present; otherwise hash the cookie. Fall back
  // to a stable "anon" sentinel.
  const material = auth || cookie;
  if (!material) return "anon";
  return createHash("sha256")
    .update(RL_HASH_SALT)
    .update(material)
    .digest("hex")
    .slice(0, 32);
}

export interface RateLimitOpts {
  /** Tokens allowed in `windowMs`. */
  limit: number;
  windowMs: number;
}

export function rateLimitTake(key: string, opts: RateLimitOpts): { ok: true } | { ok: false; retryAfterSec: number } {
  const now = Date.now();
  // BUG_AUDIT #052: drop idle buckets before allocating new ones so the
  // Map stays bounded under high-cardinality key streams.
  sweepExpired(now);
  let b = BUCKETS.get(key);
  if (!b) {
    b = { tokens: opts.limit, lastRefillMs: now, lastTouchedMs: now };
    BUCKETS.set(key, b);
  }
  b.lastTouchedMs = now;
  // Refill: linear over the window.
  const elapsed = now - b.lastRefillMs;
  if (elapsed > 0) {
    const refill = (elapsed / opts.windowMs) * opts.limit;
    b.tokens = Math.min(opts.limit, b.tokens + refill);
    b.lastRefillMs = now;
  }
  if (b.tokens >= 1) {
    b.tokens -= 1;
    return { ok: true };
  }
  // 1 - tokens worth of refill needed at limit/windowMs rate.
  const needed = 1 - b.tokens;
  const msToNext = Math.ceil((needed * opts.windowMs) / opts.limit);
  return { ok: false, retryAfterSec: Math.max(1, Math.ceil(msToNext / 1000)) };
}

/** Rate-limit response helper. */
export function rateLimitResponse(retryAfterSec: number): Response {
  return new Response(
    JSON.stringify({ error: "rate limit exceeded", retryAfterSec }),
    {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": String(retryAfterSec),
      },
    },
  );
}

/** Test-only: clear all buckets. */
export function __resetRateLimitForTests(): void {
  BUCKETS.clear();
  lastSweepMs = 0;
}

/** Test-only: observe BUCKETS Map size. See BUG_AUDIT #052. */
export function __bucketCountForTests(): number {
  return BUCKETS.size;
}
