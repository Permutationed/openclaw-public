import type { Page } from "playwright";
import {
  withXPage,
  saveFailureScreenshot,
  isXProfileBootstrapped,
} from "@/lib/x/playwright-driver-x";
import { X_URLS } from "@/lib/x/x-selectors";

export interface DeleteTweetInput {
  /** Numeric tweet id, OR a full https://x.com/<handle>/status/<id> URL. */
  tweetId?: string;
  tweetUrl?: string;
}

export interface DeleteTweetResult {
  ok: boolean;
  error?: string;
}

const TWEET_PATH_RE = /^\/[^/]+\/status\/(\d+)(?:\/|$)/;
const ALLOWED_X_HOSTS = new Set(["x.com", "www.x.com", "twitter.com", "www.twitter.com"]);

/**
 * Resolve a tweet URL or numeric ID into a canonical x.com status URL +
 * the parsed tweet ID.
 *
 * previously the validator was a regex that ran anywhere in the
 * input string, so `https://evil.example/?next=https://x.com/.../status/123`
 * passed and the browser navigated to the attacker page. Now we parse the
 * URL with `new URL()` and require the actual hostname to be on the X
 * allowlist.
 */
export function resolveTweetTarget(input: DeleteTweetInput): { url: string; tweetId: string } | null {
  if (input.tweetUrl) {
    let parsed: URL;
    try {
      parsed = new URL(input.tweetUrl);
    } catch {
      return null;
    }
    if (!ALLOWED_X_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const m = TWEET_PATH_RE.exec(parsed.pathname);
    if (!m) return null;
    const id = m[1];
    // Reconstruct canonical URL — drops fragment/query/extra path noise.
    return { url: X_URLS.statusFor(id), tweetId: id };
  }
  if (input.tweetId && /^\d+$/.test(input.tweetId)) {
    return { url: X_URLS.statusFor(input.tweetId), tweetId: input.tweetId };
  }
  return null;
}

const MORE_BUTTON_CANDIDATES = [
  '[data-testid="caret"]',
  'button[aria-label="More"]',
];

const DELETE_MENU_CANDIDATES = [
  'div[role="menuitem"]:has-text("Delete")',
  '[data-testid="Dropdown"] :text("Delete")',
];

const CONFIRM_DELETE_CANDIDATES = [
  '[data-testid="confirmationSheetConfirm"]',
  'button:has-text("Delete")',
];

async function tryClickFirst(
  page: Page,
  selectors: readonly string[],
  timeoutMs = 4000,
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

export async function deleteXTweet(
  input: DeleteTweetInput,
): Promise<DeleteTweetResult> {
  const target = resolveTweetTarget(input);
  if (!target) return { ok: false, error: "tweetId or tweetUrl required (or URL not on x.com/twitter.com)" };
  if (!(await isXProfileBootstrapped())) {
    return {
      ok: false,
      error: "x browser profile not bootstrapped — run `bun scripts/login-x.ts`",
    };
  }

  let outcome: DeleteTweetResult = { ok: false, error: "no outcome" };
  try {
    await withXPage(async (page) => {
      page.setDefaultTimeout(15_000);
      page.setDefaultNavigationTimeout(20_000);

      try {
        await page.goto(target.url, { waitUntil: "domcontentloaded" });
      } catch (err) {
        outcome = { ok: false, error: `navigation failed: ${(err as Error).message}` };
        return;
      }
      await page.waitForTimeout(1500);

      // Scope to the article element that contains a status link for the
      // requested tweet ID. Without this, on pages with replies, quoted
      // tweets, or "more from this thread" entries, the FIRST visible caret
      // could open a different tweet's menu and we'd delete that one.
      //
      // Use a combined selector that anchors the ID either at the end of
      // the path or followed by `/` to avoid the prefix-collision case
      // (id `123` matching `/status/1234`).
      const idEndSelector = `article:has(a[href$="/status/${target.tweetId}"])`;
      const idSlashSelector = `article:has(a[href*="/status/${target.tweetId}/"])`;
      let article;
      try {
        article = page.locator(`${idEndSelector}, ${idSlashSelector}`).first();
        await article.waitFor({ timeout: 6000 });
      } catch {
        await saveFailureScreenshot(page, "no_target_article");
        outcome = {
          ok: false,
          error: `tweet article for id ${target.tweetId} not found on page`,
        };
        return;
      }

      if (!(await clickInside(article, MORE_BUTTON_CANDIDATES))) {
        await saveFailureScreenshot(page, "no_caret");
        outcome = { ok: false, error: "tweet caret button not found" };
        return;
      }
      await page.waitForTimeout(500);

      // The menu opens at page level (portal'd outside the article), so
      // these selectors are page-scoped. The MORE button click above
      // determined which tweet the menu refers to.
      if (!(await tryClickFirst(page, DELETE_MENU_CANDIDATES))) {
        await saveFailureScreenshot(page, "no_delete_menu");
        outcome = { ok: false, error: "Delete menu item not found (only the tweet's owner can delete it)" };
        return;
      }
      await page.waitForTimeout(500);

      if (!(await tryClickFirst(page, CONFIRM_DELETE_CANDIDATES, 5000))) {
        await saveFailureScreenshot(page, "no_confirm");
        outcome = { ok: false, error: "Delete confirmation button not found" };
        return;
      }
      await page.waitForTimeout(1500);
      // [BUG_AUDIT #121] Verify the delete actually committed before
      // returning ok. Pre-fix the function returned ok:true immediately
      // after clicking confirm — if X surfaced an "Unable to delete"
      // toast, the row stayed published and our caller would mark the
      // local status as deleted. Strategy: navigate back to the canonical
      // tweet URL and check whether X surfaces a "deleted" page (404 /
      // "This Post was deleted by the Post author" / "page doesn't
      // exist"). Treat the inability to confirm as a failure so the
      // caller doesn't lie about the deletion.
      try {
        await page.goto(target.url, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(1500);
        const bodyText = (await page
          .evaluate(() => document.body?.innerText?.slice(0, 5000) ?? "")
          .catch(() => "")
          ).toLowerCase();
        const deletedSignals = [
          "this post was deleted",
          "this tweet was deleted",
          "post was deleted",
          "tweet was deleted",
          "page doesn't exist",
          "page does not exist",
          "hmm...this page doesn",
          "post not found",
        ];
        const looksDeleted = deletedSignals.some((s) => bodyText.includes(s));
        // The article may also simply be absent from the page when
        // X serves the deleted-tweet placeholder.
        const idEndSelector = `article:has(a[href$="/status/${target.tweetId}"])`;
        const idSlashSelector = `article:has(a[href*="/status/${target.tweetId}/"])`;
        const articleStillThere = await page
          .locator(`${idEndSelector}, ${idSlashSelector}`)
          .first()
          .isVisible({ timeout: 1500 })
          .catch(() => false);
        if (!looksDeleted && articleStillThere) {
          await saveFailureScreenshot(page, "delete_not_verified");
          outcome = {
            ok: false,
            error:
              "delete confirmation clicked but tweet is still visible at canonical URL — treating as failure",
          };
          return;
        }
        outcome = { ok: true };
      } catch (err) {
        // If verification navigation fails, fail closed — operator
        // should re-run rather than rely on an unverified delete.
        await saveFailureScreenshot(page, "delete_verify_threw");
        outcome = {
          ok: false,
          error: `delete verification failed: ${(err as Error).message}`,
        };
      }
    });
  } catch (err) {
    outcome = { ok: false, error: `exception: ${(err as Error).message}` };
  }
  return outcome;
}

async function clickInside(
  scope: import("playwright").Locator,
  selectors: readonly string[],
  timeoutMs = 4000,
): Promise<boolean> {
  for (const sel of selectors) {
    try {
      const loc = scope.locator(sel).first();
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
