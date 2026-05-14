// Side-effecting verification helpers.
//   - headCheckDomain: HEAD request with timeout + redirect cap. Used to
//     prove a candidate company actually exists at the claimed domain.
//   - compareCrossVerification: pure compare of two Sonar discovery results.

import { isValidLinkedInUrl, normalizeName } from "./validate";
import type { CrossVerifyOutcome, CrossVerifyOut, PersonDiscoveryOut } from "./types";

export interface HeadCheckResult {
  ok: boolean;
  status: number | null;
  finalUrl: string | null;
}

/**
 * HEAD https://<domain>, follow up to 2 redirects, 5s timeout.
 * Returns ok=true on 2xx/3xx (the company has a reachable web presence);
 * ok=false on DNS failure, timeout, 4xx, 5xx.
 */
export async function headCheckDomain(
  domain: string,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<HeadCheckResult> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const f = opts.fetchImpl ?? fetch;

  // A2.8: Set redirect: "manual" and do NOT follow redirects at all (SSRF).
  // Just check if the initial HEAD succeeds (2xx or 3xx).
  const url = `https://${domain}`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await f(url, { method: "HEAD", redirect: "manual", signal: ctl.signal });
    clearTimeout(timer);
    if (r.status >= 200 && r.status < 400) {
      return { ok: true, status: r.status, finalUrl: url };
    }
    return { ok: false, status: r.status, finalUrl: url };
  } catch {
    clearTimeout(timer);
    return { ok: false, status: null, finalUrl: url };
  }
}

export interface CrossVerifyComparison {
  outcome: CrossVerifyOutcome;
  /** The agreed-upon URL when outcome === 'match'; the discovery URL otherwise. */
  primaryUrl: string | null;
  /** Set on outcome === 'conflict'; the cross-verify URL that disagreed. */
  secondaryUrl: string | null;
}

/**
 * Compare an initial person-discovery payload to a cross-verify payload.
 * The cross-verify call uses a deliberately different prompt so collisions
 * are a strong signal of correctness.
 */
export function compareCrossVerification(
  initial: Pick<PersonDiscoveryOut, "firstName" | "lastName" | "linkedinUrl">,
  alt: CrossVerifyOut,
): CrossVerifyComparison {
  // No initial LinkedIn URL → there's nothing meaningful to verify.
  if (!isValidLinkedInUrl(initial.linkedinUrl ?? "")) {
    return { outcome: "skipped", primaryUrl: null, secondaryUrl: null };
  }
  // Cross-verify returned nothing → missing. Drops verified-status.
  if (!isValidLinkedInUrl(alt.linkedinUrl ?? "")) {
    return { outcome: "missing", primaryUrl: initial.linkedinUrl, secondaryUrl: null };
  }
  const sameUrl = canonicalLinkedIn(initial.linkedinUrl!) === canonicalLinkedIn(alt.linkedinUrl!);
  const initialName = combineName(initial.firstName, initial.lastName);
  const altName = combineName(alt.firstName, alt.lastName);
  const sameName = !!initialName && !!altName && namesAgree(initialName, altName);

  if (sameUrl && sameName) return { outcome: "match", primaryUrl: initial.linkedinUrl, secondaryUrl: null };
  if (sameUrl && !sameName) return { outcome: "conflict", primaryUrl: initial.linkedinUrl, secondaryUrl: alt.linkedinUrl };
  // Different URLs (whether names match or not) — conflict.
  return { outcome: "conflict", primaryUrl: initial.linkedinUrl, secondaryUrl: alt.linkedinUrl };
}

function canonicalLinkedIn(url: string): string {
  return url.toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/\/+$/, "");
}

function combineName(first: string | null, last: string | null): string | null {
  if (!first && !last) return null;
  return [first, last].filter(Boolean).join(" ");
}

function namesAgree(a: string, b: string): boolean {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // A2.7: Require first names to match (or one is an initial matching the
  // other's first letter). Last-name-only match is insufficient.
  const aTokens = na.split(" ").filter(Boolean);
  const bTokens = nb.split(" ").filter(Boolean);
  if (aTokens.length < 2 || bTokens.length < 2) return false;
  const aFirst = aTokens[0];
  const bFirst = bTokens[0];
  const aLast = aTokens[aTokens.length - 1];
  const bLast = bTokens[bTokens.length - 1];
  if (aLast !== bLast) return false;
  // First names must match or one must be a single-char initial of the other
  if (aFirst === bFirst) return true;
  if (aFirst.length === 1 && bFirst.startsWith(aFirst)) return true;
  if (bFirst.length === 1 && aFirst.startsWith(bFirst)) return true;
  return false;
}
