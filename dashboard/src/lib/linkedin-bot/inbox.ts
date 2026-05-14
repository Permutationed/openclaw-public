import { promises as fs } from "node:fs";
import { join } from "node:path";
import { withPage } from "@/lib/linkedin-bot/playwright-driver";
import { probeForCooldown, setCooldown } from "@/lib/linkedin-bot/cooldown";
import { appendJsonlLine } from "@/lib/file-lock";
import { env } from "@/lib/env";

function inboxFile(): string {
  return join(env.HOME, ".openclaw", "dashboard", "channels", "linkedin", "inbox.jsonl");
}

// Cap readInbox tail-read so megabytes of historical sweeps don't pin the UI.
const READ_TAIL_BYTES = 256 * 1024;

export interface InboxThread {
  threadKey: string;
  sender: string;
  preview: string;
  unread: boolean;
  capturedAt: string;
  href?: string;
}

export interface InboxSweepResult {
  ok: boolean;
  threads: InboxThread[];
  note: string;
  startedAt: string;
  endedAt: string;
}

export async function sweepInbox(): Promise<InboxSweepResult> {
  const startedAt = new Date().toISOString();
  let threads: InboxThread[] = [];
  let note = "";
  let ok = false;

  try {
    threads = await withPage(async (page) => {
      page.setDefaultNavigationTimeout(25_000);
      await page.goto("https://www.linkedin.com/messaging/", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2_500);

      const probe = await probeForCooldown(page);
      if (probe) {
        await setCooldown(probe.reason, { detail: probe.detail, durationMs: probe.durationMs });
        note = `cooldown:${probe.reason}`;
        return [];
      }
      if (/\/login|\/uas|\/authwall/i.test(page.url())) {
        note = `not logged in: ${page.url()}`;
        return [];
      }

      // Scrape the thread list. LinkedIn uses .msg-conversation-listitem with
      // unread state on a child class. Selectors target the visible inbox rail.
      // BUG-A-6 (high): the previous detection was three CSS-class selectors
      // (msg-conversation-listitem--unread, [class*=unread], notification-
      // badge). LinkedIn re-skins all three on the same release; when that
      // happens every row silently reports unread:false and pollReplies skips
      // every alert. Add structural / ARIA-based fallbacks plus a global
      // "did we observe ANY unread-shaped element on the page" sanity probe;
      // when zero rows look unread but the page says it has unread messages,
      // refuse to persist the unread:false flags.
      const scrape = await page.evaluate(() => {
        const nodes = Array.from(
          document.querySelectorAll(
            ".msg-conversation-listitem, li.msg-conversations-container__convo-item",
          ),
        );
        const out: Array<{ sender: string; preview: string; unread: boolean; href?: string }> = [];
        for (const node of nodes) {
          const senderEl =
            node.querySelector(".msg-conversation-listitem__participant-names") ||
            node.querySelector("[class*=participant-names]") ||
            node.querySelector("h3");
          const previewEl =
            node.querySelector(".msg-conversation-card__message-snippet") ||
            node.querySelector("[class*=message-snippet]") ||
            node.querySelector("[class*=preview]");
          const linkEl = node.querySelector("a[href*='/messaging/thread/']") as HTMLAnchorElement | null;
          const ariaLabel = (node.getAttribute("aria-label") ?? "").toLowerCase();
          const unread =
            node.classList.contains("msg-conversation-listitem--unread") ||
            !!node.querySelector("[class*=unread]") ||
            (node.querySelector("[class*=msg-conversation-card__participant-names]")?.classList.contains("notification-badge") ?? false) ||
            // Structural / ARIA fallbacks — survive class re-skins.
            !!node.querySelector("[data-test-conversation-unread='true']") ||
            !!node.querySelector("[aria-label*='unread' i]") ||
            !!node.querySelector(".notification-badge") ||
            ariaLabel.includes("unread");
          out.push({
            sender: (senderEl?.textContent ?? "").trim(),
            preview: (previewEl?.textContent ?? "").trim().slice(0, 120),
            unread,
            href: linkEl?.href,
          });
        }
        // Global sanity probe: does the page contain any unread-shaped marker
        // anywhere (notification badges in the rail, page heading badges, etc.)?
        // Used to detect the "every row reports false but the page actually
        // has unread messages" failure mode.
        const pageHasUnreadMarker =
          !!document.querySelector(".notification-badge") ||
          !!document.querySelector("[class*='unread']") ||
          !!document.querySelector("[aria-label*='unread' i]") ||
          /\bunread\b/i.test(document.title);
        return { rows: out, pageHasUnreadMarker };
      });

      const now = new Date().toISOString();
      // threadKey from the LinkedIn thread URL — stable per conversation; preview text rotates.
      let result: InboxThread[] = scrape.rows
        .filter((c) => c.sender)
        .map((c) => ({
          threadKey: hrefToThreadKey(c.href, c.sender, c.preview),
          sender: c.sender,
          preview: c.preview,
          unread: c.unread,
          href: c.href,
          capturedAt: now,
        }));

      const detectedUnreadCount = result.filter((t) => t.unread).length;
      // BUG-A-6 (high): if the page itself shows unread markers but every row
      // we scraped came back unread:false, the per-row class probes have
      // drifted. Refuse to persist the (almost certainly wrong) unread:false
      // bits — return ok:false so pollReplies short-circuits and we don't
      // stamp state files with values that block future legitimate alerts.
      if (
        result.length > 0 &&
        detectedUnreadCount === 0 &&
        scrape.pageHasUnreadMarker
      ) {
        ok = false;
        note = `unread-detection-drift: ${result.length} threads scraped, 0 detected unread, but page-level unread marker present — refusing to persist`;
        return [];
      }
      ok = true;
      note = `captured ${result.length} threads (${detectedUnreadCount} unread)`;
      return result;
    });
  } catch (err) {
    note = `error: ${(err as Error).message}`;
  }

  await persistInbox(threads);
  return {
    ok,
    threads,
    note,
    startedAt,
    endedAt: new Date().toISOString(),
  };
}

/**
 * Derive a stable thread key. LinkedIn's `/messaging/thread/<id>/` href is
 * stable per conversation; if href is unavailable, fall back to a
 * sender+preview slice (the previous, unstable scheme) so we degrade
 * rather than producing a single bucket.
 */
function hrefToThreadKey(href: string | undefined, sender: string, preview: string): string {
  if (href) {
    const m = href.match(/\/messaging\/thread\/([^/?#]+)/);
    if (m && m[1]) return `t:${m[1]}`;
    // Hash-style fallback: strip query/fragment.
    return `u:${href.split("?")[0]}`;
  }
  const senderKey = sender.toLowerCase().replace(/\s+/g, "-");
  return `${senderKey}-${preview.slice(0, 16) || "noprev"}`;
}

async function persistInbox(threads: InboxThread[]): Promise<void> {
  if (threads.length === 0) return;
  const file = inboxFile();
  for (const t of threads) await appendJsonlLine(file, t);
}

export async function readInbox(): Promise<{ threads: InboxThread[]; malformed: number }> {
  // Tail-read + dedupe by threadKey so a megabyte log collapses to the latest snapshot.
  let raw = "";
  let malformed = 0;
  const file = inboxFile();
  try {
    const stat = await fs.stat(file);
    if (stat.size <= READ_TAIL_BYTES) {
      raw = await fs.readFile(file, "utf8");
    } else {
      const fh = await fs.open(file, "r");
      try {
        const buf = Buffer.alloc(READ_TAIL_BYTES);
        await fh.read(buf, 0, READ_TAIL_BYTES, stat.size - READ_TAIL_BYTES);
        raw = buf.toString("utf8");
        // Drop the (likely partial) first line.
        const nl = raw.indexOf("\n");
        if (nl >= 0) raw = raw.slice(nl + 1);
      } finally {
        await fh.close();
      }
    }
  } catch {
    return { threads: [], malformed: 0 };
  }
  // Dedupe by threadKey, keeping the LAST occurrence (most recent capture)
  // so the UI sees the latest preview/unread state and not stale history.
  const byKey = new Map<string, InboxThread>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const t = JSON.parse(trimmed) as InboxThread;
      if (!t || typeof t.threadKey !== "string") {
        malformed += 1;
        continue;
      }
      byKey.set(t.threadKey, t);
    } catch {
      malformed += 1;
    }
  }
  return { threads: [...byKey.values()], malformed };
}
