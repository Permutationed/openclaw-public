import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { fetchWithTimeout } from "@/lib/with-timeout";

interface OpenClawConfigShape {
  channels?: {
    telegram?: {
      enabled?: boolean;
      botToken?: string;
    };
  };
}

/**
 * M18 fix: mirror `rejectRedactedPlaceholder` from
 * `approval-bridge/src/config.ts`. A user copying `openclaw.example.json`
 * forgetting to swap `<REDACTED>` would otherwise ship the literal string
 * as the bot token — Telegram returns 401 with no actionable error and the
 * dashboard silently never delivers messages.
 */
function rejectRedactedPlaceholder(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (trimmed === "<REDACTED>" || /^<\s*redacted\s*>$/i.test(trimmed)) {
    console.warn(
      `[telegram] botToken is the literal placeholder "<REDACTED>" from openclaw.example.json; copy a real token into ~/.openclaw/openclaw.json or set the matching env var / keychain entry. Treating as missing.`,
    );
    return null;
  }
  return trimmed;
}

// size+mtime cache invalidate immediately on a write; the 30s wall-time TTL is
// a backstop against fs.stat returning a stale mtime (some FUSE/SMB mounts).
// Token-rotation paths must call clearTelegramTokenCache() to invalidate
// in-process callers that have already paid for a fresh stat within the TTL.
interface TokenCache {
  token: string | null;
  mtimeMs: number;
  size: number;
  cachedAt: number;
}
let cache: TokenCache | undefined;
const CACHE_TTL_MS = 30_000;

export async function loadTelegramToken(): Promise<string | null> {
  const cfgPath = join(env.OPENCLAW_DIR, "openclaw.json");
  const now = Date.now();
  let mtime = 0;
  let size = -1;
  try {
    const stat = await fs.stat(cfgPath);
    mtime = stat.mtimeMs;
    size = stat.size;
  } catch {
    /* file missing — treat as no token */
  }
  if (
    cache &&
    cache.mtimeMs === mtime &&
    cache.size === size &&
    now - cache.cachedAt < CACHE_TTL_MS
  ) {
    return cache.token;
  }
  let token: string | null = null;
  try {
    const raw = await fs.readFile(cfgPath, "utf8");
    const cfg = JSON.parse(raw) as OpenClawConfigShape;
    const t = cfg.channels?.telegram;
    if (t?.enabled && t.botToken) {
      token = rejectRedactedPlaceholder(t.botToken);
    }
  } catch {
    /* fall through: token stays null */
  }
  cache = { token, mtimeMs: mtime, size, cachedAt: now };
  return token;
}

export function clearTelegramTokenCache(): void {
  cache = undefined;
}

export interface TelegramSendResult {
  ok: boolean;
  messageId?: number;
  error?: string;
}

export async function sendTelegram({
  chatId,
  text,
  link,
}: {
  chatId: string;
  text: string;
  link?: string;
}): Promise<TelegramSendResult> {
  const token = await loadTelegramToken();
  if (!token) {
    return { ok: false, error: "telegram bot token not configured" };
  }
  // Telegram rejects messages over 4096 chars; the leads
  // formatter only truncated body+draft snippets, leaving sender/subject/
  // enrichment unbounded. Cap at the safe boundary at the sender to
  // guarantee delivery even when an upstream formatter drifts.
  // also truncate an overlong `link` itself before
  // computing room for `text` — a multi-KB tracking URL would otherwise
  // push the combined message past 4096 even after `text` is empty.
  const TELEGRAM_MAX_TEXT = 4096;
  const ellipsis = "\n…[truncated]";
  const LINK_MAX = Math.max(0, TELEGRAM_MAX_TEXT - 64); // leave at least 64 chars for text
  let safeLink = link ?? "";
  if (safeLink.length > LINK_MAX) {
    safeLink = safeLink.slice(0, LINK_MAX);
  }
  const linkSuffix = safeLink ? `\n\n${safeLink}` : "";
  const linkLen = linkSuffix.length;
  let safeText = text;
  if (safeText.length + linkLen > TELEGRAM_MAX_TEXT) {
    const room = Math.max(0, TELEGRAM_MAX_TEXT - linkLen - ellipsis.length);
    safeText = safeText.slice(0, room) + ellipsis;
  }
  const fullText = safeText + linkSuffix;
  // Final defensive cap — if anything still drifted past the limit, hard-trim.
  const cappedText = fullText.length > TELEGRAM_MAX_TEXT
    ? fullText.slice(0, TELEGRAM_MAX_TEXT)
    : fullText;
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  try {
    const r = await fetchWithTimeout(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: cappedText,
        disable_web_page_preview: false,
      }),
      timeoutMs: 8_000,
    });
    // Cloudflare/upstream return HTML on 5xx; check content-type so the user
    // sees the HTTP status, not a JSON parser error.
    const ct = r.headers.get("content-type") ?? "";
    const looksJson = /\bapplication\/json\b/i.test(ct);
    if (!looksJson) {
      let snippet = "";
      try {
        snippet = (await r.text()).slice(0, 160).replace(/\s+/g, " ").trim();
      } catch {
        /* ignore */
      }
      return {
        ok: false,
        error: `HTTP ${r.status}${snippet ? ` — ${snippet}` : ""}`,
      };
    }
    let j: {
      ok?: boolean;
      result?: { message_id?: number };
      description?: string;
    };
    try {
      j = (await r.json()) as typeof j;
    } catch (err) {
      return {
        ok: false,
        error: `HTTP ${r.status} — JSON parse failed: ${(err as Error).message}`,
      };
    }
    if (!r.ok || !j.ok) {
      return { ok: false, error: j.description ?? `HTTP ${r.status}` };
    }
    return { ok: true, messageId: j.result?.message_id };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
