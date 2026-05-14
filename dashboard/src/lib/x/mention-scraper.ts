import type { Page } from "playwright";
import { withXPage, saveFailureScreenshot } from "@/lib/x/playwright-driver-x";
import { X_URLS, X_SELECTORS } from "@/lib/x/x-selectors";
import { newId } from "@/lib/x-likes/store";

export interface MentionEvent {
  id: string;
  tweetId: string;
  authorHandle: string;
  authorName: string;
  text: string;
  url: string;
  capturedAt: string;
  postedAt?: string;
}

export interface ScrapeMentionsOpts {
  /** Stop scrolling once we see this tweetId (cheap incremental sync). */
  sinceTweetId?: string;
  /** Hard cap on returned events. Stops scrolling once reached. */
  limit?: number;
  /** Cap on scroll cycles. Default 200. */
  maxScrolls?: number;
  /** Milliseconds to wait between scrolls for new content to load. */
  scrollDelayMs?: number;
}

interface ExtractedCard {
  tweetId: string;
  authorHandle: string;
  authorName: string;
  text: string;
  url: string;
  postedAt?: string;
}

const DEFAULT_MAX_SCROLLS = 200;
const DEFAULT_SCROLL_DELAY_MS = 1500;
const STALL_RUNS_TO_STOP = 3;

export class MentionScrapeError extends Error {
  constructor(
    message: string,
    public readonly screenshotPath: string | null,
  ) {
    super(message);
    this.name = "MentionScrapeError";
  }
}

export async function scrapeMentions(
  opts: ScrapeMentionsOpts = {},
): Promise<MentionEvent[]> {
  return withXPage(async (page) => doScrape(page, opts));
}

async function doScrape(
  page: Page,
  opts: ScrapeMentionsOpts,
): Promise<MentionEvent[]> {
  const max = opts.maxScrolls ?? DEFAULT_MAX_SCROLLS;
  const delay = opts.scrollDelayMs ?? DEFAULT_SCROLL_DELAY_MS;
  page.setDefaultNavigationTimeout(30_000);

  await page.goto(X_URLS.mentions, { waitUntil: "domcontentloaded" });
  try {
    await page.waitForSelector(X_SELECTORS.tweetCard[0], { timeout: 15_000 });
  } catch {
    const shot = await saveFailureScreenshot(page, "mentions-no-cards");
    const url = page.url();
    throw new MentionScrapeError(
      `no tweet cards on ${url} (logged out, redirected, or DOM changed)`,
      shot,
    );
  }

  const seen = new Set<string>();
  const out: MentionEvent[] = [];
  let stalls = 0;
  let foundSinceId = false;
  let lastScrollY = -1;
  let lastScrollHeight = -1;

  for (let scrollIdx = 0; scrollIdx < max; scrollIdx++) {
    const batch = await extractVisibleMentions(page);
    let newThisScroll = 0;
    for (const t of batch) {
      if (seen.has(t.tweetId)) continue;
      seen.add(t.tweetId);
      if (opts.sinceTweetId && t.tweetId === opts.sinceTweetId) {
        foundSinceId = true;
        break;
      }
      out.push({
        id: newId(),
        tweetId: t.tweetId,
        authorHandle: t.authorHandle,
        authorName: t.authorName,
        text: t.text,
        url: t.url,
        capturedAt: new Date().toISOString(),
        postedAt: t.postedAt,
      });
      newThisScroll += 1;
      if (opts.limit !== undefined && out.length >= opts.limit) break;
    }

    if (foundSinceId) break;
    if (opts.limit !== undefined && out.length >= opts.limit) break;

    const { scrollY, scrollHeight } = (await page.evaluate(() => ({
      scrollY: window.scrollY,
      scrollHeight: document.documentElement.scrollHeight,
    }))) as { scrollY: number; scrollHeight: number };

    const scrolledFurther =
      scrollY > lastScrollY || scrollHeight > lastScrollHeight;

    if (newThisScroll === 0 && !scrolledFurther) {
      stalls += 1;
      if (stalls >= STALL_RUNS_TO_STOP) break;
    } else {
      stalls = 0;
    }

    lastScrollY = scrollY;
    lastScrollHeight = scrollHeight;

    await page.evaluate(() => window.scrollBy(0, window.innerHeight * 0.9));
    await page.waitForTimeout(delay);
  }

  return out;
}

async function extractVisibleMentions(page: Page): Promise<ExtractedCard[]> {
  return page.evaluate((sel) => {
    const out: ExtractedCard[] = [];
    const cards = document.querySelectorAll<HTMLElement>(sel.cardSelector);
    cards.forEach((card) => {
      // Quoted tweets render as a nested `[role="link"]` inside the card.
      // Any anchor reached via `closest("a[href*='/status/']")` from a time
      // element inside that nested wrapper points at the QUOTED tweet, not
      // the outer mention — attribution would flip [C-9]. We resolve the
      // outer permalink by walking direct children of the card and taking
      // the first time element whose closest anchor is NOT inside a nested
      // quote wrapper.
      const isInsideQuotedTweet = (el: Element | null): boolean => {
        let cur: Element | null = el;
        while (cur && cur !== card) {
          // X uses [role="link"][tabindex="0"] (or similar) for the quoted
          // tweet click target. Treat any nested role="link" inside the
          // article as a quote boundary we must not cross.
          if (cur.getAttribute && cur.getAttribute("role") === "link") return true;
          cur = cur.parentElement;
        }
        return false;
      };

      const timeEls = card.querySelectorAll<HTMLTimeElement>(sel.timeSelector);
      let timeEl: HTMLTimeElement | null = null;
      let permalinkHref: string | null = null;
      for (const t of Array.from(timeEls)) {
        if (isInsideQuotedTweet(t)) continue;
        const anchor = t.closest<HTMLAnchorElement>("a[href*='/status/']");
        if (!anchor) continue;
        if (isInsideQuotedTweet(anchor)) continue;
        timeEl = t;
        permalinkHref = anchor.getAttribute("href");
        break;
      }
      if (!permalinkHref) {
        // Fallback: pick the first permalink anchor that's NOT nested inside
        // a quoted-tweet wrapper. Without this guard a quote-tweet card with
        // no top-level time element falls through to the inner quoted
        // permalink and misattributes the mention.
        const fallbacks = card.querySelectorAll<HTMLAnchorElement>(sel.permalinkSelector);
        for (const a of Array.from(fallbacks)) {
          if (isInsideQuotedTweet(a)) continue;
          permalinkHref = a.getAttribute("href");
          if (permalinkHref) break;
        }
      }
      if (!permalinkHref) return;

      const m = permalinkHref.match(/\/([^/]+)\/status\/(\d+)/);
      if (!m) return;
      const authorHandle = m[1];
      const tweetId = m[2];

      const textEl = card.querySelector<HTMLElement>(sel.textSelector);
      const text = (textEl?.innerText ?? "").trim();
      if (!text) return;

      const userBlock = card.querySelector<HTMLElement>(sel.userNameSelector);
      const authorName = (userBlock?.querySelector("span")?.textContent ?? authorHandle).trim();

      const postedAt = timeEl?.getAttribute("datetime") ?? undefined;

      const url = permalinkHref.startsWith("http")
        ? permalinkHref
        : `https://x.com${permalinkHref}`;

      out.push({
        tweetId,
        authorHandle,
        authorName,
        text,
        url,
        postedAt: postedAt ?? undefined,
      });
    });
    return out;
  }, {
    cardSelector: X_SELECTORS.tweetCard[0],
    permalinkSelector: X_SELECTORS.tweetPermalink[0],
    textSelector: X_SELECTORS.tweetText[0],
    userNameSelector: X_SELECTORS.tweetUserName[0],
    timeSelector: X_SELECTORS.tweetTime[0],
  }) as Promise<ExtractedCard[]>;
}
