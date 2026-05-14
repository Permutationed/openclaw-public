import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { env } from "@/lib/env";
import { withPage } from "@/lib/linkedin-bot/playwright-driver";
import {
  LI_POST_SELECTORS,
  LI_POST_TEXT_MAX,
  LI_URLS,
} from "@/lib/linkedin-bot/linkedin-selectors";

const NAV_TIMEOUT_MS = 25_000;
const STEP_TIMEOUT_MS = 6_000;

/**
 * BUG-A-23 (low): grapheme-aware slice so a multi-codepoint emoji at the
 * 119/120 boundary doesn't get split into half a surrogate pair (which then
 * never appears in the DOM normalized text and causes the post-URL fallback
 * resolver to miss the entry). Falls back to JS character slice when
 * Intl.Segmenter is unavailable (older runtimes).
 */
function graphemeSlice(s: string, n: number): string {
  if (typeof Intl !== "undefined" && (Intl as { Segmenter?: unknown }).Segmenter) {
    try {
      const seg = new Intl.Segmenter("en", { granularity: "grapheme" });
      const out: string[] = [];
      for (const piece of seg.segment(s)) {
        out.push(piece.segment);
        if (out.length >= n) break;
      }
      return out.join("");
    } catch {
      /* fall through */
    }
  }
  // Surrogate-pair-safe fallback via Array.from (each entry is a code point).
  return Array.from(s).slice(0, n).join("");
}
const FAILURES_DIR = join(
  env.HOME,
  ".openclaw",
  "dashboard",
  "playwright",
  "li-failures",
);

export interface PostUpdateInput {
  text: string;
  /** Reserved for v2; ignored when present in v1. */
  mediaUrls?: string[];
}

export interface PostUpdateResult {
  ok: boolean;
  postedUrl?: string;
  postId?: string;
  error?: string;
  failureScreenshot?: string;
}

export interface PostInputValidation {
  ok: boolean;
  reason?: string;
}

export function validatePostInput(input: PostUpdateInput): PostInputValidation {
  const text = (input.text ?? "").trim();
  if (!text) return { ok: false, reason: "text required" };
  if (text.length > LI_POST_TEXT_MAX) {
    return {
      ok: false,
      reason: `text too long (max ${LI_POST_TEXT_MAX} chars)`,
    };
  }
  return { ok: true };
}

async function dumpFailureScreenshot(
  page: Page,
  reason: string,
): Promise<string | undefined> {
  try {
    await fs.mkdir(FAILURES_DIR, { recursive: true });
    const slug = reason
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 40);
    const file = join(
      FAILURES_DIR,
      `post-${new Date().toISOString().replace(/[:.]/g, "-")}-${slug}.png`,
    );
    await page.screenshot({ path: file, fullPage: false });
    return file;
  } catch {
    return undefined;
  }
}

async function tryClickFirst(
  page: Page,
  selectors: readonly string[],
  timeoutMs = STEP_TIMEOUT_MS,
): Promise<boolean> {
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if (await loc.isVisible({ timeout: 1500 })) {
        await loc.click({ timeout: timeoutMs });
        return true;
      }
    } catch {
      /* try next */
    }
  }
  return false;
}

async function findFirstVisible(
  page: Page,
  selectors: readonly string[],
  timeoutMs = STEP_TIMEOUT_MS,
): Promise<string | null> {
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if (await loc.isVisible({ timeout: timeoutMs })) return sel;
    } catch {
      /* try next */
    }
  }
  return null;
}

export async function postLinkedInUpdate(
  input: PostUpdateInput,
): Promise<PostUpdateResult> {
  const v = validatePostInput(input);
  if (!v.ok) return { ok: false, error: v.reason };
  if (input.mediaUrls && input.mediaUrls.length > 0) {
    // Defer media uploads to v2 — flag the input but proceed text-only so the
    // caller's flow doesn't silently drop the request.
    console.warn(
      "[linkedin-bot/post] mediaUrls ignored in v1; text-only post will run",
    );
  }

  let outcome: PostUpdateResult = { ok: false, error: "no outcome" };
  try {
    await withPage(async (page) => {
      page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);

      const goto = await page.goto(LI_URLS.feed, { waitUntil: "domcontentloaded" });
      const status = goto?.status() ?? 0;
      if (!goto || status >= 400) {
        outcome = {
          ok: false,
          error: `feed load failed (status ${status})`,
          failureScreenshot: await dumpFailureScreenshot(page, "feed-status"),
        };
        return;
      }
      if (/\/login|\/uas|\/authwall/i.test(page.url())) {
        outcome = {
          ok: false,
          error: "not logged in (auth wall)",
          failureScreenshot: await dumpFailureScreenshot(page, "auth-wall"),
        };
        return;
      }

      // Click "Start a post"
      const startClicked = await tryClickFirst(
        page,
        LI_POST_SELECTORS.startPostButton,
      );
      if (!startClicked) {
        outcome = {
          ok: false,
          error: "Start a post button not found",
          failureScreenshot: await dumpFailureScreenshot(page, "no-start-post"),
        };
        return;
      }

      const composerSel = await findFirstVisible(
        page,
        LI_POST_SELECTORS.composerEditable,
      );
      if (!composerSel) {
        outcome = {
          ok: false,
          error: "post composer did not open",
          failureScreenshot: await dumpFailureScreenshot(page, "no-composer"),
        };
        return;
      }
      // Per-char typing for short posts (human cadence); long posts use a fast contenteditable.innerText burst.
      await page.click(composerSel);
      const TYPE_DELAY_MS = 8;
      const FAST_PATH_THRESHOLD = 1200; // 1200 * 8ms = 9.6s
      if (input.text.length <= FAST_PATH_THRESHOLD) {
        await page.keyboard.type(input.text, { delay: TYPE_DELAY_MS });
      } else {
        await page.evaluate((args) => {
          const el = document.querySelector(args.sel) as HTMLElement | null;
          if (!el) return;
          el.focus();
          (el as HTMLElement).innerText = args.text;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }, { sel: composerSel, text: input.text });
        await page.keyboard.press("End");
        await page.keyboard.type(" ", { delay: TYPE_DELAY_MS });
        await page.keyboard.press("Backspace");
      }

      const posted = await tryClickFirst(page, LI_POST_SELECTORS.postButton);
      if (!posted) {
        outcome = {
          ok: false,
          error: "Post button not found",
          failureScreenshot: await dumpFailureScreenshot(page, "no-post-button"),
        };
        return;
      }

      const confirmed = await findFirstVisible(
        page,
        LI_POST_SELECTORS.postedToast,
        6000,
      );
      if (!confirmed) {
        outcome = {
          ok: false,
          error: "no posted-toast confirmation",
          failureScreenshot: await dumpFailureScreenshot(page, "no-toast"),
        };
        return;
      }

      // previously scraped the topmost feed entry's data-urn,
      // which can be an OLDER post when the feed hasn't yet refreshed
      // with the just-submitted update. Prefer the success toast's own
      // "View post" link (the canonical authoritative URL); fall back
      // to scraping the feed only if the toast lacks a link AND we can
      // verify the entry's text fragment matches what we just submitted.
      const postedUrl = await page.evaluate((expectedTextSlice) => {
        // First: try the toast's link (most authoritative).
        const toast = document.querySelector('[data-test-toast-message] a[href*="/feed/update/"], [role="alert"] a[href*="/feed/update/"], a[href*="/feed/update/urn:li:activity"]');
        if (toast) {
          const href = (toast as HTMLAnchorElement).href || "";
          const m = href.match(/urn:li:activity:(\d+)/);
          if (m) return { url: href, id: m[1] };
        }
        // Fallback: feed scrape, but ONLY if the entry's text matches the
        // first ~120 chars of what we submitted. Otherwise it's a stale
        // entry and we'd be returning the wrong URL.
        const candidates = Array.from(
          document.querySelectorAll('div.feed-shared-update-v2[data-urn], article[data-urn]'),
        );
        for (const el of candidates) {
          const urn = el.getAttribute("data-urn") ?? "";
          const m = urn.match(/urn:li:activity:(\d+)/);
          if (!m) continue;
          const text = (el as HTMLElement).innerText.replace(/\s+/g, " ").trim();
          // Loose match: the post body (without trailing whitespace) appears in the entry text.
          if (expectedTextSlice && text.includes(expectedTextSlice)) {
            return { url: `https://www.linkedin.com/feed/update/${urn}/`, id: m[1] };
          }
        }
        return { url: "", id: "" };
      }, graphemeSlice(input.text, 120).replace(/\s+/g, " ").trim());

      outcome = {
        ok: true,
        postedUrl: postedUrl.url || undefined,
        postId: postedUrl.id || undefined,
      };
    }, { headed: false });
  } catch (err) {
    outcome = {
      ok: false,
      error: `exception: ${(err as Error).message}`,
    };
  }

  return outcome;
}
