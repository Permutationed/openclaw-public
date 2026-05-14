/**
 * safe-href.ts — XSS-via-href guard for component anchors.
 *
 * React deliberately does NOT block `javascript:` (or `data:`,
 * `vbscript:`) URLs in `href` attributes. When we render anchors built
 * from scraped or AI-emitted data we MUST validate the scheme/host
 * ourselves before binding the URL — otherwise a single bad row can
 * inject a click-to-execute payload into the operator console. See
 * BUG_AUDIT B#8 (Origami ResultsTable.linkedinUrl) and B#9 (LinkedIn
 * InviteCard.profileUrl).
 *
 * Usage:
 *   const safe = safeExternalHref(person.linkedinUrl, ["linkedin.com"]);
 *   safe ? <a href={safe} /> : <span>{person.linkedinUrl ?? "—"}</span>;
 */

const ALLOWED_SCHEMES = new Set(["http:", "https:"]);

/**
 * Returns the URL only when:
 *   - it parses as an absolute URL,
 *   - the scheme is `http:` or `https:`, and
 *   - the host (lower-cased) matches one of `allowedHosts`, either
 *     exactly (`linkedin.com`) or as a subdomain (`*.linkedin.com`).
 *
 * Returns `undefined` for any input that fails validation. Callers
 * should fall back to plain text rendering when this returns
 * `undefined` so a malicious row never becomes a clickable link.
 *
 * `allowedHosts` is a closed allowlist — the caller decides which
 * hosts are reachable. There is no implicit default.
 */
export function safeExternalHref(
  url: string | null | undefined,
  allowedHosts: readonly string[],
): string | undefined {
  if (typeof url !== "string") return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (!host) return undefined;
  for (const allowed of allowedHosts) {
    const a = allowed.toLowerCase();
    if (host === a || host.endsWith(`.${a}`)) {
      return parsed.toString();
    }
  }
  return undefined;
}
