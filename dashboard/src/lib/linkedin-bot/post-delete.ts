import type { Page } from "playwright";
import { withPage } from "@/lib/linkedin-bot/playwright-driver";

const NAV_TIMEOUT_MS = 25_000;

export interface DeletePostInput {
  /** Either a full feed-update URL or just the urn:li:activity:<id> token. */
  postUrl?: string;
  postId?: string;
}

export interface DeletePostResult {
  ok: boolean;
  error?: string;
}

function buildFeedUrl(input: DeletePostInput): string | null {
  if (input.postUrl) {
    if (/^https?:\/\//.test(input.postUrl)) return input.postUrl;
    if (input.postUrl.startsWith("urn:li:activity:")) {
      return `https://www.linkedin.com/feed/update/${input.postUrl}/`;
    }
  }
  if (input.postId) {
    return `https://www.linkedin.com/feed/update/urn:li:activity:${input.postId}/`;
  }
  return null;
}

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

const MORE_BUTTON_CANDIDATES = [
  'button[aria-label*="More actions" i]',
  'button[aria-label*="Open control menu" i]',
  'button.feed-shared-control-menu__trigger',
];

const DELETE_MENU_ITEM_CANDIDATES = [
  'div[role="menuitem"]:has-text("Delete post")',
  'span:has-text("Delete post")',
  'button:has-text("Delete post")',
];

const CONFIRM_DELETE_CANDIDATES = [
  'button:has-text("Delete"):not(:has-text("Don\'t"))',
  'button[data-control-name="delete_modal_confirm"]',
  'button.artdeco-modal__confirm-dialog-btn',
];

export async function deleteLinkedInPost(
  input: DeletePostInput,
): Promise<DeletePostResult> {
  const url = buildFeedUrl(input);
  if (!url) return { ok: false, error: "postUrl or postId required" };

  let outcome: DeletePostResult = { ok: false, error: "no outcome" };
  try {
    await withPage(async (page) => {
      page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
      const goto = await page.goto(url, { waitUntil: "domcontentloaded" });
      const status = goto?.status() ?? 0;
      if (!goto || status >= 400) {
        outcome = { ok: false, error: `feed-update load failed (status ${status})` };
        return;
      }
      if (/\/login|\/uas|\/authwall/i.test(page.url())) {
        outcome = { ok: false, error: "not logged in (auth wall)" };
        return;
      }

      await page.waitForTimeout(1500);

      if (!(await tryClickFirst(page, MORE_BUTTON_CANDIDATES))) {
        outcome = { ok: false, error: "More actions button not found on post" };
        return;
      }
      await page.waitForTimeout(500);

      if (!(await tryClickFirst(page, DELETE_MENU_ITEM_CANDIDATES))) {
        outcome = { ok: false, error: "Delete post menu item not found" };
        return;
      }
      await page.waitForTimeout(500);

      if (!(await tryClickFirst(page, CONFIRM_DELETE_CANDIDATES, 5000))) {
        outcome = { ok: false, error: "Delete confirmation button not found" };
        return;
      }

      await page.waitForTimeout(1500);
      outcome = { ok: true };
    }, { headed: false });
  } catch (err) {
    outcome = { ok: false, error: `exception: ${(err as Error).message}` };
  }
  return outcome;
}
