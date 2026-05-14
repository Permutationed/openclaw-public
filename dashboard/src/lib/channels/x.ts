import { env } from "@/lib/env";
import { getSecret } from "@/lib/secrets";
import { fetchWithTimeout, TimeoutError } from "@/lib/with-timeout";
import { codepointLength } from "@/lib/x/rules";

interface PostizIntegration {
  id: string;
  name?: string;
  identifier?: string;
  providerIdentifier?: string;
  picture?: string;
  type?: string;
}

export interface XSendInput {
  text: string;
  replyToTweetId?: string;
  scheduleAt?: Date;
}

export interface XSendResult {
  ok: boolean;
  postizPostId?: string;
  scheduledFor?: string;
  error?: string;
}

const POSTIZ_PROVIDER = "x";

function postizApiKey(): string | null {
  return getSecret("POSTIZ_API_KEY", "POSTIZ_API_KEY");
}

function postizBase(): string {
  return env.POSTIZ_BASE_URL.replace(/\/+$/, "") + "/public/v1";
}

let cachedXIntegrationId: string | null = null;
let cachedAt = 0;
const INTEGRATION_TTL_MS = 5 * 60_000;

async function fetchXIntegrationId(): Promise<string | null> {
  // Explicit override via env wins over auto-detection. Use this when the
  // Postiz account has multiple X integrations (personal + brand) and you
  // need deterministic routing.
  const override = process.env.POSTIZ_X_INTEGRATION_ID?.trim();
  if (override) return override;

  const apiKey = postizApiKey();
  if (!apiKey) return null;
  if (cachedXIntegrationId && Date.now() - cachedAt < INTEGRATION_TTL_MS) {
    return cachedXIntegrationId;
  }
  try {
    const r = await fetchWithTimeout(`${postizBase()}/integrations`, {
      headers: postizAuthHeaders(apiKey),
      timeoutMs: 8_000,
    });
    if (!r.ok) return null;
    const list = (await r.json()) as PostizIntegration[];
    const xs = list.filter(
      (i) =>
        i.providerIdentifier === POSTIZ_PROVIDER ||
        i.identifier === POSTIZ_PROVIDER ||
        i.type === POSTIZ_PROVIDER,
    );
    if (xs.length === 0) return null;
    if (xs.length > 1) {
      // Fail closed [C-2]: silently picking xs[0] in a multi-account
      // workspace can publish from the WRONG X account. Require operator
      // to pin POSTIZ_X_INTEGRATION_ID rather than guess.
      console.error(
        `[x/postiz] ${xs.length} X integrations found in Postiz; refusing to auto-select. ` +
          `Set POSTIZ_X_INTEGRATION_ID to one of: ${xs
            .map((i) => `${i.name ?? "(unnamed)"}=${i.id}`)
            .join(", ")}.`,
      );
      return null;
    }
    cachedXIntegrationId = xs[0].id;
    cachedAt = Date.now();
    return cachedXIntegrationId;
  } catch {
    return null;
  }
}

/**
 * Build Postiz auth headers. Postiz versions vary on whether the
 * Authorization header expects the raw key or `Bearer <key>`. Default to
 * raw (matches the official self-host docs) but allow the `Bearer` prefix
 * via env when running against a deployment that requires it.
 */
function postizAuthHeaders(apiKey: string): Record<string, string> {
  if (process.env.POSTIZ_AUTH_SCHEME === "bearer") {
    return { Authorization: `Bearer ${apiKey}` };
  }
  return { Authorization: apiKey };
}

export function clearXIntegrationCache(): void {
  cachedXIntegrationId = null;
  cachedAt = 0;
}

export async function isPostizConfigured(): Promise<boolean> {
  return Boolean(postizApiKey());
}

/**
 * input validation parity with `validateXBrowserInput`. Empty
 * text, oversize, control chars in body, non-numeric reply ID — reject
 * locally so we return a clean ok:false instead of letting Postiz fail
 * later with an opaque error.
 */
function validatePostizInput(input: XSendInput): { ok: true } | { ok: false; error: string } {
  const text = (input.text ?? "").trim();
  if (!text) return { ok: false, error: "text is required" };
  // Code-point length (shared with rules.validate) to match the gate
  // and X's own counting; UTF-16 .length double-counts emoji and
  // falsely rejects posts the gate would accept [C-9].
  const len = codepointLength(text);
  if (len > 280) return { ok: false, error: `text too long (${len} > 280)` };
  if (/[\u0000-\u001f\u007f]/.test(text)) return { ok: false, error: "text contains control characters" };
  if (input.replyToTweetId !== undefined && !/^\d+$/.test(input.replyToTweetId)) {
    return { ok: false, error: "replyToTweetId must be numeric" };
  }
  return { ok: true };
}

export async function sendX(input: XSendInput): Promise<XSendResult> {
  const apiKey = postizApiKey();
  if (!apiKey) {
    return { ok: false, error: "POSTIZ_API_KEY not configured (keychain or env)" };
  }
  // apply the same input validation the browser sender does
  // so a malformed payload returns ok:false locally instead of a vendor
  // 500 minutes later.
  const validation = validatePostizInput(input);
  if (!validation.ok) return { ok: false, error: validation.error };
  const integrationId = await fetchXIntegrationId();
  if (!integrationId) {
    return {
      ok: false,
      error: "no X integration found in Postiz — connect your X account in the Postiz UI first",
    };
  }
  // `scheduleAt instanceof Date` is true for invalid Dates,
  // and toISOString() throws RangeError on invalid Dates. Validate with
  // Number.isFinite(getTime()) so a bad input becomes ok:false in the
  // result contract instead of a thrown exception.
  const isScheduled =
    input.scheduleAt instanceof Date && Number.isFinite(input.scheduleAt.getTime());
  if (input.scheduleAt instanceof Date && !isScheduled) {
    return { ok: false, error: "scheduleAt is an invalid Date" };
  }
  const date = isScheduled ? input.scheduleAt!.toISOString() : new Date().toISOString();
  const body = {
    type: isScheduled ? "schedule" : "now",
    date,
    shortLink: false,
    tags: [],
    posts: [
      {
        integration: { id: integrationId },
        value: [{ content: input.text, image: [] }],
        settings: buildXSettings(input.replyToTweetId),
      },
    ],
  };
  let r: Response;
  try {
    r = await fetchWithTimeout(`${postizBase()}/posts`, {
      method: "POST",
      headers: {
        ...postizAuthHeaders(apiKey),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      timeoutMs: 15_000,
    });
  } catch (err) {
    // Normalize ALL vendor-side exceptions (timeout, DNS, TLS, socket
    // reset, etc.) into ok:false so callers get a stable result contract
    // instead of a thrown exception that bypasses the gate's error path
    // [C-3].
    if (err instanceof TimeoutError) {
      return { ok: false, error: "Postiz request timed out" };
    }
    return {
      ok: false,
      error: `Postiz request failed: ${(err as Error).message ?? String(err)}`,
    };
  }
  try {
    const j = (await r.json().catch(() => ({}))) as {
      id?: string;
      postId?: string;
      message?: string;
      error?: string;
    };
    if (!r.ok) {
      // On 404/4xx, the cached integration ID may be stale (Postiz
      // user removed and re-added the X account, rotating the ID). Drop the
      // cache so the next call re-fetches.
      if (r.status === 404) clearXIntegrationCache();
      return {
        ok: false,
        error: j.message ?? j.error ?? `Postiz HTTP ${r.status}`,
      };
    }
    // Phase 4.2: emit audit-event landmark.
    try {
      const { appendEvent } = await import("@/server/audit");
      appendEvent({
        ts: Date.now(),
        kind: "x.postiz_post",
        what: isScheduled
          ? `X post scheduled for ${date}`
          : `X post published`,
        actor: "claw",
        meta: { postId: j.id ?? j.postId, length: input.text.length },
      });
    } catch {
      /* audit failure must not break the send */
    }
    return {
      ok: true,
      postizPostId: j.id ?? j.postId,
      scheduledFor: date,
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

interface PostizXSettings {
  __type: "x";
  who_can_reply_post: "everyone";
  active_thread_finisher?: boolean;
  in_reply_to_tweet_id?: string;
}

function buildXSettings(replyToTweetId?: string): PostizXSettings {
  const settings: PostizXSettings = {
    __type: "x",
    who_can_reply_post: "everyone",
  };
  if (replyToTweetId) settings.in_reply_to_tweet_id = replyToTweetId;
  return settings;
}

/**
 * Extract a tweet ID from any X/Twitter URL form we might encounter:
 *   - https://x.com/<handle>/status/<id>
 *   - https://x.com/i/status/<id>
 *   - https://x.com/i/web/status/<id>
 *   - https://twitter.com/... (any of the above)
 *   - With or without ?ref=, ?s=, fragments, mobile/www subdomains
 *
 * Returns the tweet ID string (numeric) or null if no /status/<digits>
 * segment is found in the path. Uses URL parsing rather than a single
 * regex so the prefix segment count doesn't matter.
 */
const HOST_RE = /^(?:(?:www|mobile)\.)?(?:twitter\.com|x\.com)$/i;

export function tweetIdFromUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!HOST_RE.test(parsed.hostname)) return null;
  const segs = parsed.pathname.split("/").filter(Boolean);
  const idx = segs.indexOf("status");
  if (idx < 0 || idx === segs.length - 1) return null;
  const candidate = segs[idx + 1];
  return /^\d+$/.test(candidate) ? candidate : null;
}

/**
 * Extract the canonical author handle from an X URL when present, or null
 * when the URL uses a generic prefix like `/i/status/<id>` or
 * `/i/web/status/<id>` (those don't carry the author handle in the path).
 *
 * Used by the per-target reply cap so we don't bucket every reply at
 * `x.com/i/status/...` under the fake handle "i".
 */
const RESERVED_PATH_SEGMENTS = new Set([
  "i", "intent", "compose", "home", "explore", "notifications", "messages",
  "settings", "search", "hashtag", "lists", "bookmarks", "communities",
]);

export function authorHandleFromUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!HOST_RE.test(parsed.hostname)) return null;
  const segs = parsed.pathname.split("/").filter(Boolean);
  if (segs.length === 0) return null;
  const candidate = segs[0].toLowerCase();
  if (RESERVED_PATH_SEGMENTS.has(candidate)) return null;
  return candidate;
}
