import type { Page } from "playwright";
import {
  withXPage,
  saveFailureScreenshot,
  isXProfileBootstrapped,
} from "@/lib/x/playwright-driver-x";
import { X_URLS, X_SELECTORS, firstMatching } from "@/lib/x/x-selectors";

const X_TWEET_MAX = 280;

export interface XBrowserSendInput {
  text: string;
  /** If set, post a reply to this tweet ID instead of a top-level post. */
  replyToTweetId?: string;
}

export interface XBrowserSendResult {
  ok: boolean;
  postedTweetId?: string;
  postedUrl?: string;
  error?: string;
}

export interface XBrowserValidationResult {
  ok: boolean;
  error?: string;
}

/**
 * Validate input for the browser X sender. Same shape as email's validation
 * function so callers can pre-flight before opening a browser.
 *
 * Rules:
 * - text: required, non-empty after trim
 * - text: ≤ 280 chars (X limit; an over-length post errors at the post button)
 * - text: no NUL or other control chars except newline / carriage return
 * - replyToTweetId: digits only if provided
 */
export function validateXBrowserInput(input: XBrowserSendInput): XBrowserValidationResult {
  const text = String(input.text ?? "");
  if (!text.trim()) return { ok: false, error: "text required" };
  // Code-point length, not UTF-16 code units, so emoji tweets aren't rejected client-side.
  const cpLen = [...text].length;
  if (cpLen > X_TWEET_MAX) {
    return { ok: false, error: `text exceeds ${X_TWEET_MAX} chars (got ${cpLen})` };
  }
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (ch === "\n" || ch === "\r") continue;
    if (code < 32 || code === 127) {
      return { ok: false, error: "text contains control characters" };
    }
  }
  if (input.replyToTweetId !== undefined) {
    if (!/^\d+$/.test(input.replyToTweetId)) {
      return { ok: false, error: "replyToTweetId must be a numeric tweet id" };
    }
  }
  return { ok: true };
}

/** Returns true if the browser sender is even possible (profile dir exists). */
export async function isXBrowserConfigured(): Promise<boolean> {
  return isXProfileBootstrapped();
}

/**
 * Send a tweet (or reply) by driving a Playwright page against x.com using the
 * persistent profile. Returns the canonical posted URL when successful.
 *
 * On any selector-timeout or unexpected DOM, screenshots `~/.openclaw/dashboard/playwright/x-failures/<ts>.png`
 * and returns `{ok: false, error}` so the gate can mark the queue item.
 */
export async function sendXViaBrowser(input: XBrowserSendInput): Promise<XBrowserSendResult> {
  const v = validateXBrowserInput(input);
  if (!v.ok) return { ok: false, error: v.error ?? "invalid input" };

  if (!(await isXProfileBootstrapped())) {
    return {
      ok: false,
      error: "x browser profile not bootstrapped — run `bun scripts/login-x.ts`",
    };
  }

  let result: XBrowserSendResult;
  try {
    result = await withXPage(async (page) => {
      page.setDefaultTimeout(15_000);
      page.setDefaultNavigationTimeout(20_000);
      return await runComposeFlow(page, input);
    });
  } catch (err) {
    result = { ok: false, error: (err as Error).message };
  }
  try {
    const { appendEvent } = await import("@/server/audit");
    appendEvent({
      ts: Date.now(),
      kind: "x.browser_post",
      what: result.ok
        ? `X browser post${input.replyToTweetId ? ` (reply to ${input.replyToTweetId})` : ""}`
        : `X browser post failed: ${result.error ?? "?"}`,
      actor: "claw",
      meta: {
        replyToTweetId: input.replyToTweetId,
        textLength: input.text.length,
        ok: result.ok,
        error: result.error,
        postedUrl: result.postedUrl,
        postedTweetId: result.postedTweetId,
      },
    });
  } catch {
    /* audit failure must not break the send */
  }
  return result;
}

async function runComposeFlow(page: Page, input: XBrowserSendInput): Promise<XBrowserSendResult> {
  // 1. Navigate. Either to /home (top-level post) or to the parent status (reply).
  const target = input.replyToTweetId
    ? X_URLS.statusFor(input.replyToTweetId)
    : X_URLS.home;
  try {
    await page.goto(target, { waitUntil: "domcontentloaded" });
  } catch (err) {
    return { ok: false, error: `navigation failed: ${(err as Error).message}` };
  }

  // 2. Login check — X redirects unauthenticated users to /login or /i/flow/login.
  const url = page.url();
  if (X_SELECTORS.loginRedirectPattern.test(url)) {
    return { ok: false, error: "not_logged_in" };
  }
  if (await firstMatching(page, X_SELECTORS.loggedOutSurface)) {
    return { ok: false, error: "not_logged_in" };
  }
  await dismissBlockingDialogs(page);

  // 2a. Account verification [C-2]: when EXPECTED_X_HANDLE is set, confirm
  // the logged-in profile matches before publishing. Without this, a swapped
  // browser profile (login-x ran under a different account) would post
  // publicly under the wrong handle.
  const expectedHandle = process.env.EXPECTED_X_HANDLE?.trim().replace(/^@/, "").toLowerCase();
  if (expectedHandle) {
    const actual = await readLoggedInHandle(page);
    if (!actual) {
      await saveFailureScreenshot(page, "handle_unknown");
      return {
        ok: false,
        error: `account verification failed: could not read logged-in handle (expected @${expectedHandle})`,
      };
    }
    if (actual !== expectedHandle) {
      await saveFailureScreenshot(page, "handle_mismatch");
      return {
        ok: false,
        error: `account mismatch: expected @${expectedHandle}, profile shows @${actual} — refusing to post`,
      };
    }
  }

  // 3. Open the compose surface.
  if (input.replyToTweetId) {
    const replySel = await waitForFirstMatching(page, X_SELECTORS.replyButton, 20_000);
    if (!replySel) {
      await saveFailureScreenshot(page, "no_reply_button");
      return { ok: false, error: "reply button not found" };
    }
    await page.click(replySel);
  } else if (!(await firstMatching(page, X_SELECTORS.textarea))) {
    const composeSel = await waitForFirstMatching(page, X_SELECTORS.composeButton, 20_000);
    if (!composeSel) {
      if (await firstMatching(page, X_SELECTORS.loggedOutSurface)) {
        return { ok: false, error: "not_logged_in" };
      }
      await saveFailureScreenshot(page, "no_compose_button");
      return { ok: false, error: "compose button not found" };
    }
    await page.click(composeSel);
  }
  await dismissBlockingDialogs(page);

  // 4. Wait for textarea and type.
  const textareaSel = await waitForFirstMatching(page, X_SELECTORS.textarea, 10_000);
  if (!textareaSel) {
    await saveFailureScreenshot(page, "no_textarea");
    return { ok: false, error: "compose textarea did not appear" };
  }
  const textarea = input.replyToTweetId
    ? page.locator(textareaSel).last()
    : page.locator(textareaSel).first();
  await textarea.click({ force: true });
  // [BUG_AUDIT #120] Clear any restored-draft text BEFORE typing the
  // new payload. X auto-restores the previous compose draft when the
  // composer is reopened — pre-fix we typed our text on top of
  // whatever was there, producing a tweet like
  //   "<old draft>foo<new payload>"
  // (Cmd+A + Backspace). After clearing, verify the editor is empty
  // before proceeding; if it's still populated (selection failed), bail
  // rather than appending to whatever leftover content remains.
  try {
    const isMac = process.platform === "darwin";
    await page.keyboard.press(isMac ? "Meta+A" : "Control+A");
    await page.keyboard.press("Backspace");
    // Verify the editor is empty (or contains only whitespace) before
    // typing.
    const remaining = (await textarea.innerText().catch(() => "")).trim();
    if (remaining.length > 0) {
      await saveFailureScreenshot(page, "compose_not_cleared");
      return {
        ok: false,
        error: `compose editor still contains text after clear (got ${remaining.length} chars) — refusing to append to restored draft`,
      };
    }
  } catch (err) {
    // If clearing throws (selector doesn't support innerText, etc.),
    // bail rather than risk appending to a restored draft.
    await saveFailureScreenshot(page, "compose_clear_threw");
    return {
      ok: false,
      error: `compose clear failed: ${(err as Error).message}`,
    };
  }
  // Mild human-like jitter so we don't paste 280 chars in 5ms.
  await page.keyboard.type(input.text, { delay: 18 });

  // 5. Click the post button — scoped to the compose surface that owns
  // the textarea we just typed into. Without this scoping, the side-nav
  // "Post" button (also rendered as `[data-testid="tweetButtonInline"]`
  // in some skins) can be the LAST visible enabled match and we'd click
  // it instead, composing a top-level post when the user requested a
  // reply [C-67].
  const clickedPost = await clickPostButtonForTextarea(
    page,
    textareaSel,
    X_SELECTORS.postButton,
  );
  if (!clickedPost) {
    await saveFailureScreenshot(page, "no_post_button");
    return { ok: false, error: "post button not found" };
  }

  // 6. Wait for the success toast and scrape the canonical URL.
  // The toast contains a "View" anchor pointing at /<handle>/status/<id>.
  const toastLink = await waitForFirstMatching(page, X_SELECTORS.toastViewLink, 12_000);
  if (toastLink) {
    const href = await page.getAttribute(toastLink, "href");
    if (href) {
      const fullUrl = href.startsWith("http") ? href : `https://x.com${href}`;
      const id = parseTweetIdFromUrl(fullUrl);
      return {
        ok: true,
        postedUrl: fullUrl,
        postedTweetId: id ?? undefined,
      };
    }
  }

  // No View link found within 12s. Check for known error surfaces and
  // surface those explicitly. The previous code's "any toast = success"
  // fallback was a blacklist: toasts whose text didn't
  // match a small failure regex were marked sent. We now require the
  // success-specific toastViewLink as the ONLY positive signal — anything
  // else is treated as failure with whatever diagnostic info we can grab.
  const errorSel = await firstMatching(page, X_SELECTORS.rateLimitBanner);
  if (errorSel) {
    const errorText = await page.locator(errorSel).first().innerText().catch(() => "");
    await saveFailureScreenshot(page, "error_banner");
    return {
      ok: false,
      error: `X surfaced an error: ${errorText.slice(0, 200) || "(no message text)"}`,
    };
  }

  const toastSel = await firstMatching(page, X_SELECTORS.successToast);
  if (toastSel) {
    const toastText = (await page.locator(toastSel).first().innerText().catch(() => "")).toLowerCase();
    await saveFailureScreenshot(page, "ambiguous_toast");
    return {
      ok: false,
      error: `X toast appeared without a success "View" link — treating as failure (text: ${toastText.slice(0, 200) || "(empty)"})`,
    };
  }

  await saveFailureScreenshot(page, "no_success_toast");
  return { ok: false, error: "no success confirmation after clicking post" };
}

async function waitForFirstMatching(
  page: Page,
  candidates: readonly string[],
  timeoutMs: number,
): Promise<string | null> {
  // BUG_AUDIT #143 (rescue follow-up): page.$ returns the first ATTACHED
  // node — including hidden, disabled, or aria-hidden ones. The X compose
  // overlay frequently keeps stale buttons attached after the dialog
  // closes. Require visibility before returning a match so callers click
  // the live element.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of candidates) {
      try {
        const el = await page.$(sel);
        if (el) {
          const visible = await el.isVisible().catch(() => false);
          if (visible) return sel;
        }
      } catch {
        /* try next */
      }
    }
    await page.waitForTimeout(200);
  }
  return null;
}

/**
 * Click the post button that belongs to the SAME compose surface as the
 * textarea we just typed into [C-67]. Strategy:
 *
 *   1. If an active `[role="dialog"]` contains the textarea, restrict
 *      the post-button search to inside that dialog (reply / inline
 *      compose modal).
 *   2. Otherwise scope to the closest ancestor that also contains a
 *      post-button candidate. Implemented via Playwright's `:has()`
 *      engine — `*:has(<textarea>):has(<post-button>)` locates the
 *      shared compose container and we click the button inside it.
 *   3. Fall back to the FIRST visible-enabled candidate (was: LAST,
 *      which selected the side-nav post button that lives at the bottom
 *      of the document).
 */
async function clickPostButtonForTextarea(
  page: Page,
  textareaSel: string,
  candidates: readonly string[],
): Promise<boolean> {
  // Strategy 1: dialog-scoped search.
  const dialogLoc = page.locator(`[role="dialog"]:has(${textareaSel})`);
  const dialogCount = await dialogLoc.count().catch(() => 0);
  if (dialogCount > 0) {
    if (await tryClickFirstVisible(dialogLoc.first(), candidates)) return true;
  }

  // Strategy 2: scope to the smallest container that holds BOTH the
  // textarea and the post button.
  for (const sel of candidates) {
    const container = page.locator(`*:has(${textareaSel}):has(${sel})`).last();
    const containerCount = await container.count().catch(() => 0);
    if (containerCount === 0) continue;
    if (await tryClickFirstVisible(container, [sel])) return true;
  }

  // Strategy 3: first (not last) visible-enabled candidate page-wide.
  for (const sel of candidates) {
    const locator = page.locator(sel);
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const candidate = locator.nth(i);
      const visible = await candidate.isVisible().catch(() => false);
      const enabled = await candidate.isEnabled().catch(() => false);
      if (!visible || !enabled) continue;
      await candidate.click();
      return true;
    }
  }
  return false;
}

async function tryClickFirstVisible(
  scope: ReturnType<Page["locator"]>,
  candidates: readonly string[],
): Promise<boolean> {
  for (const sel of candidates) {
    const locator = scope.locator(sel);
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const c = locator.nth(i);
      const visible = await c.isVisible().catch(() => false);
      const enabled = await c.isEnabled().catch(() => false);
      if (!visible || !enabled) continue;
      await c.click();
      return true;
    }
  }
  return false;
}

async function dismissBlockingDialogs(page: Page): Promise<void> {
  for (let i = 0; i < 3; i++) {
    if (!(await firstMatching(page, X_SELECTORS.blockingDialog))) return;
    const closeSel = await firstMatching(page, X_SELECTORS.dialogBackButton);
    if (!closeSel) return;
    await page.locator(closeSel).last().click({ force: true });
    await page.waitForTimeout(300);
  }
}

/**
 * Read the currently logged-in X handle from the side-nav profile link.
 * Returns null if the link can't be located or the href isn't a `/<handle>`.
 *
 * The reply-page surface (statusFor) sometimes hides the side nav on
 * narrow viewports, but our headless context uses a 1280-wide viewport so
 * the AppTabBar profile link is rendered. Used only as a soft check —
 * the gate cap above EXPECTED_X_HANDLE handles the empty case.
 */
async function readLoggedInHandle(page: Page): Promise<string | null> {
  for (const sel of X_SELECTORS.profileLink) {
    try {
      const href = await page.getAttribute(sel, "href", { timeout: 5_000 });
      if (!href) continue;
      const m = href.match(/^\/([A-Za-z0-9_]+)(?:[/?#]|$)/);
      if (m) return m[1].toLowerCase();
    } catch {
      /* try next */
    }
  }
  return null;
}

const TWEET_ID_RE = /(?:twitter\.com|x\.com)\/[^/]+\/status\/(\d+)/i;

export function parseTweetIdFromUrl(url: string): string | null {
  const m = url.match(TWEET_ID_RE);
  return m ? m[1] : null;
}
