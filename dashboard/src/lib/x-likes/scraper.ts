import type { Page } from "playwright";
import { withXPage, saveFailureScreenshot } from "@/lib/x/playwright-driver-x";
import { X_URLS, X_SELECTORS } from "@/lib/x/x-selectors";
import { authorHandleFromUrl, tweetIdFromUrl } from "@/lib/channels/x";
import type { RawLike } from "./types";

/**
 * Scrape Josh's own likes feed (/i/likes — only visible while logged in
 * as the profile owner). Reuses the persistent Playwright X profile via
 * withXPage; no new auth concerns.
 */

export interface ScrapeOpts {
  /** Stop scrolling once we see this tweetId (cheap incremental sync). */
  sinceTweetId?: string;
  /** Hard cap on scroll cycles. Default 200 → roughly 4-5k tweets. */
  maxScrolls?: number;
  /** Milliseconds to wait between scrolls for new content to load. */
  scrollDelayMs?: number;
  /** Per-scroll progress callback for UI updates / audit logging. */
  onProgress?: (info: { scrolls: number; collected: number }) => void;
}

/** Raw-ish scraped card. `scrapedAt` is added by stampScrapedAt at persist time. */
export type ScrapedCard = Omit<RawLike, "scrapedAt">;

const DEFAULT_MAX_SCROLLS = 200;
const DEFAULT_SCROLL_DELAY_MS = 1500;
const STALL_RUNS_TO_STOP = 3;

/**
 * Thrown when the scraper can't find any tweet cards on /i/likes after
 * navigation. Most common cause is an expired X session, but it could
 * also be a DOM re-skin. Caller should treat this as a hard failure
 * rather than an "empty likes" no-op (fixes A5-9).
 */
export class LikesScrapeError extends Error {
  constructor(
    message: string,
    public readonly screenshotPath: string | null,
  ) {
    super(message);
    this.name = "LikesScrapeError";
  }
}

export async function scrapeLikedTweets(opts: ScrapeOpts = {}): Promise<ScrapedCard[]> {
  return withXPage(async (page) => {
    return doScrape(page, opts);
  });
}

async function doScrape(page: Page, opts: ScrapeOpts): Promise<ScrapedCard[]> {
  const max = opts.maxScrolls ?? DEFAULT_MAX_SCROLLS;
  const delay = opts.scrollDelayMs ?? DEFAULT_SCROLL_DELAY_MS;
  page.setDefaultNavigationTimeout(30_000);

  await page.goto(X_URLS.myLikes, { waitUntil: "domcontentloaded" });
  // Wait for the first tweet card. If it never shows, we're either logged
  // out, hit a redirect to login, or X moved the page — treat this as a
  // hard failure rather than "you have zero likes" (fixes A5-9).
  try {
    await page.waitForSelector(X_SELECTORS.tweetCard[0], { timeout: 15_000 });
  } catch {
    const shot = await saveFailureScreenshot(page, "likes-no-cards");
    const url = page.url();
    throw new LikesScrapeError(
      `no tweet cards on ${url} (logged out, redirected, or DOM changed)`,
      shot,
    );
  }

  const seen = new Set<string>();
  const out: ScrapedCard[] = [];
  let stalls = 0;
  let foundSinceId = false;
  let lastScrollY = -1;
  let lastScrollHeight = -1;

  for (let scrollIdx = 0; scrollIdx < max; scrollIdx++) {
    const batch = await extractVisibleTweets(page);
    let newThisScroll = 0;
    for (const t of batch) {
      if (seen.has(t.tweetId)) continue;
      seen.add(t.tweetId);
      if (opts.sinceTweetId && t.tweetId === opts.sinceTweetId) {
        foundSinceId = true;
        break;
      }
      out.push(t);
      newThisScroll += 1;
    }

    opts.onProgress?.({ scrolls: scrollIdx + 1, collected: out.length });

    if (foundSinceId) break;

    // Stall detection considers BOTH novelty AND scroll position progress.
    // A "stall" only counts when we couldn't add new tweetIds AND the page
    // didn't actually scroll further. Without the scroll-progress check we
    // can stop early on cards that briefly repeat across virtualized
    // re-renders even though more content is loading just below
    // (fixes A5-10).
    const { scrollY, scrollHeight } = await page.evaluate(() => ({
      scrollY: window.scrollY,
      scrollHeight: document.documentElement.scrollHeight,
    }));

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

/**
 * In-page DOM walk. Extracts every currently-rendered tweet card.
 *
 * Quote-tweet handling: we resolve the *outer* tweet's permalink via the
 * time element's parent anchor, not via the first `/status/` link in the
 * card (which can be a nested quoted-tweet anchor) — fixes A5-12.
 */
async function extractVisibleTweets(page: Page): Promise<ScrapedCard[]> {
  return page.evaluate((sel) => {
    const out: ScrapedCard[] = [];
    const cards = document.querySelectorAll<HTMLElement>(sel.cardSelector);
    cards.forEach((card) => {
      // Skip retweets — the wrapper has a "social context" header.
      const socialCtx = card.querySelector('[data-testid="socialContext"]');
      if (socialCtx && /reposted|retweeted/i.test(socialCtx.textContent ?? "")) {
        return;
      }

      // Outer permalink: walk from the time[datetime] element to its
      // ancestor anchor. Fall back to the first /status/ link only if no
      // time anchor exists.
      const timeEl = card.querySelector<HTMLTimeElement>(sel.timeSelector);
      let permalinkHref: string | null = null;
      if (timeEl) {
        const anchor = timeEl.closest<HTMLAnchorElement>("a[href*='/status/']");
        if (anchor) permalinkHref = anchor.getAttribute("href");
      }
      if (!permalinkHref) {
        const fallback = card.querySelector<HTMLAnchorElement>(sel.permalinkSelector);
        permalinkHref = fallback?.getAttribute("href") ?? null;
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

      const likedAt = timeEl?.getAttribute("datetime") ?? new Date().toISOString();

      let mediaCount = 0;
      sel.mediaSelectors.forEach((s) => {
        mediaCount += card.querySelectorAll(s).length;
      });

      out.push({
        tweetId,
        text,
        authorHandle,
        authorName,
        mediaCount,
        likedAt,
      });
    });
    return out;
  }, {
    cardSelector: X_SELECTORS.tweetCard[0],
    permalinkSelector: X_SELECTORS.tweetPermalink[0],
    textSelector: X_SELECTORS.tweetText[0],
    userNameSelector: X_SELECTORS.tweetUserName[0],
    timeSelector: X_SELECTORS.tweetTime[0],
    mediaSelectors: [...X_SELECTORS.tweetMedia],
  }) as Promise<ScrapedCard[]>;
}

/**
 * Fetch a single tweet by its public URL using the same logged-in session.
 * Used for manual KB additions (paste URL → preview → add).
 *
 * Strict matching: returns null if the requested tweetId isn't visible on
 * the page (deleted, protected, redirected, or page rendered an unrelated
 * tweet). Previously fell back to the first parsed card, which let pasted
 * URLs to deleted tweets import whatever happened to render — fixes A5-13.
 */
export async function fetchSingleTweet(url: string): Promise<RawLike | null> {
  // Accept every X URL form the rest of the codebase parses, not just
  // canonical /<handle>/status/<id>. Share-sheet links like
  // /i/status/<id> and /i/web/status/<id> didn't match the old regex
  // and surfaced as "malformed URL" 404s in the corpus add path [C-8].
  const tweetId = tweetIdFromUrl(url);
  if (!tweetId) return null;
  // Author handle is best-effort — share-sheet URLs don't carry it.
  // Use `i` as the navigation handle in that case (X redirects
  // /<id>/status/<id> -> the canonical /<author>/status/<id> on load).
  const handle = authorHandleFromUrl(url) ?? "i";

  return withXPage(async (page) => {
    page.setDefaultNavigationTimeout(20_000);
    try {
      await page.goto(X_URLS.tweetByHandle(handle, tweetId), {
        waitUntil: "domcontentloaded",
      });
      await page.waitForSelector(X_SELECTORS.tweetCard[0], { timeout: 10_000 });
    } catch {
      await saveFailureScreenshot(page, `single-${tweetId}`);
      return null;
    }
    const cards = await extractVisibleTweets(page);
    const target = cards.find((c) => c.tweetId === tweetId);
    if (!target) return null;
    return {
      ...target,
      scrapedAt: new Date().toISOString(),
    };
  });
}

/**
 * Decorate scraped cards with scrapedAt before persisting.
 */
export function stampScrapedAt(cards: ScrapedCard[]): RawLike[] {
  const ts = new Date().toISOString();
  return cards.map((c) => ({ ...c, scrapedAt: ts }));
}
