/**
 * Centralized DOM selectors for x.com / twitter.com.
 *
 * X re-skins constantly. Anything that touches the DOM goes through this file
 * so that a re-skin only requires editing one place.
 *
 * Each entry is an array of selector candidates tried in order — gives a small
 * cushion when X A/B-tests two layouts simultaneously.
 */

export const X_URLS = {
  home: "https://x.com/home",
  login: "https://x.com/login",
  composeIntent: "https://x.com/compose/post",
  statusFor: (id: string) => `https://x.com/i/status/${id}`,
  /** Your own likes feed — only visible when logged in as you. */
  myLikes: "https://x.com/i/likes",
  /** Single-tweet permalink for any handle (used by manual-add). */
  tweetByHandle: (handle: string, id: string) => `https://x.com/${handle}/status/${id}`,
  /** Mentions / replies feed — only visible when logged in. */
  mentions: "https://x.com/notifications/mentions",
} as const;

export const X_SELECTORS = {
  // Detect logged-in vs logged-out by URL. checkLoggedIn navigates to /home and
  // looks for a redirect to /login or /i/flow/login.
  loginRedirectPattern: /\/(login|i\/flow\/login|i\/flow\/signup)/i,
  homeUrlPattern: /\/home(\/|$|\?)/i,
  loggedOutSurface: [
    'a[href="/login"]',
    'a[href*="/i/flow/login"]',
    '[data-testid="loginButton"]',
  ],

  // Compose entry points
  composeButton: [
    '[data-testid="SideNav_NewTweet_Button"]',
    'a[href="/compose/post"]',
    'a[href="/compose/tweet"]',
  ],
  // Reply button on a single-status page
  replyButton: ['[data-testid="reply"]'],

  // Compose surface
  textarea: [
    '[data-testid="tweetTextarea_0"]',
    'div[role="textbox"][data-testid^="tweetTextarea"]',
  ],
  postButton: [
    '[data-testid="tweetButtonInline"]',
    '[data-testid="tweetButton"]',
  ],
  blockingDialog: [
    'text=Create Passcode',
  ],
  dialogBackButton: [
    'button[aria-label="Back"]',
    'div[role="button"][aria-label="Back"]',
    'button[aria-label="Close"]',
    'div[role="button"][aria-label="Close"]',
  ],

  // Success surfaces
  successToast: [
    '[data-testid="toast"]',
    'div[role="alert"]',
  ],
  // The "View" link in the post-success toast points at the new tweet.
  toastViewLink: [
    '[data-testid="toast"] a[href*="/status/"]',
    'div[role="alert"] a[href*="/status/"]',
  ],

  // Error / blocked surfaces
  rateLimitBanner: [
    '[data-testid="error-detail"]',
    'div[data-testid*="errorContainer"]',
  ],

  // ─── Likes / tweet-card parsing ────────────────────────────────────
  // X renders a virtualized timeline of <article data-testid="tweet"> nodes
  // on /i/likes. Each tweet card has nested testids we can use to pull
  // structured data without depending on classes.
  tweetCard: ['article[data-testid="tweet"]'],
  tweetText: ['[data-testid="tweetText"]'],
  /** The author block contains the display name then the @handle as separate spans. */
  tweetUserName: ['[data-testid="User-Name"]'],
  /** Time element with a datetime attribute carrying the tweet timestamp. */
  tweetTime: ['time[datetime]'],
  /**
   * Permalink to the *outer* tweet — the anchor that wraps the time element.
   * Use this in preference to a generic `a[href*="/status/"]` because tweet
   * cards can contain nested quoted-tweet anchors that match the generic
   * selector and cause attribution to flip to the quoted author.
   */
  tweetTimeLink: ['a:has(time[datetime])'],
  /**
   * Generic permalink fallback. Used only when the time-anchor lookup fails
   * (e.g. the time element is missing on a card variant). Prefer
   * `tweetTimeLink` for liked-tweet permalink extraction.
   */
  tweetPermalink: ['a[href*="/status/"]'],
  /** Photo/video thumbnails inside a tweet card. */
  tweetMedia: ['[data-testid="tweetPhoto"]', '[data-testid="videoPlayer"]'],

  /**
   * Side-nav profile link (only visible while logged in). Its href is the
   * logged-in user's handle: e.g. `/joshwang_`. Used to verify we're posting
   * from the EXPECTED_X_HANDLE before clicking post [C-2].
   */
  profileLink: [
    '[data-testid="AppTabBar_Profile_Link"]',
    'a[data-testid="AppTabBar_Profile_Link"]',
  ],
} as const;

export type SelectorList = readonly string[];

/**
 * BUG_AUDIT #081: `firstMatching` used `page.$()` which returns the first
 * *attached* element. If that element is hidden (aria-hidden, off-screen
 * virtualised cell, etc.) the selector was skipped even though a later element
 * with the same selector was fully visible.
 *
 * `pickFirstVisible` is a pure synchronous helper that iterates an array of
 * elements and returns the first one for which `isVisible` returns true.
 * Keeps the visibility probe injected so tests can run without a browser.
 */
export function pickFirstVisible<T>(
  els: T[],
  isVisible: (el: T) => boolean,
): T | undefined {
  for (const el of els) {
    if (isVisible(el)) return el;
  }
  return undefined;
}

/**
 * Try a list of selectors against a Playwright page-like object and return the
 * first one that matches at least one element. Returns null if none match.
 *
 * Caller passes page.locator-style query method to avoid pulling Playwright
 * types into this file (so it stays test-friendly without a browser).
 *
 * [BUG_AUDIT #143] Pre-fix this only checked attachment via `page.$()` —
 * an `aria-hidden` placeholder, an off-screen virtualized cell, or a
 * stale node still in the DOM after a re-render would all match. We now
 * also probe `isVisible` (when the underlying handle exposes it) and
 * skip non-visible matches. Detached / disposed handles short-circuit
 * via the surrounding try/catch.
 */
export async function firstMatching(
  page: { $: (sel: string) => Promise<unknown | null> },
  candidates: SelectorList,
): Promise<string | null> {
  for (const sel of candidates) {
    try {
      const el = await page.$(sel);
      if (!el) continue;
      // Real Playwright ElementHandles expose isVisible(). Test fakes
      // (which return a non-null sentinel) typically don't — fall back
      // to "attached counts as match" in that case so the existing
      // structural tests don't need to mock isVisible.
      const maybeVisible = (el as { isVisible?: () => Promise<boolean> }).isVisible;
      if (typeof maybeVisible === "function") {
        try {
          const visible = await maybeVisible.call(el);
          if (!visible) continue;
        } catch {
          // Visibility probe threw (detached node race) — treat as not
          // visible and try the next selector.
          continue;
        }
      }
      return sel;
    } catch {
      /* swallow, try next */
    }
  }
  return null;
}
