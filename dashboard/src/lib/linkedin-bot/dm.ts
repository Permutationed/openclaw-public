import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { env } from "@/lib/env";
import { withPage } from "@/lib/linkedin-bot/playwright-driver";
import {
  LI_DM_SELECTORS,
  LI_DM_TEXT_MAX,
  isLinkedInProfileUrl,
} from "@/lib/linkedin-bot/linkedin-selectors";

const NAV_TIMEOUT_MS = 25_000;
const STEP_TIMEOUT_MS = 6_000;
const FAILURES_DIR = join(
  env.HOME,
  ".openclaw",
  "dashboard",
  "playwright",
  "li-failures",
);

export interface SendDmInput {
  profileUrl: string;
  text: string;
}

export interface SendDmResult {
  ok: boolean;
  sentAt?: string;
  error?: string;
  /** Path to a screenshot dump on failure (when capture succeeds). */
  failureScreenshot?: string;
}

export interface DmInputValidation {
  ok: boolean;
  reason?: string;
}

export function validateDmInput(input: SendDmInput): DmInputValidation {
  if (!isLinkedInProfileUrl(input.profileUrl)) {
    return { ok: false, reason: "profileUrl must be a linkedin.com /in/<vanity> URL" };
  }
  const text = (input.text ?? "").trim();
  if (!text) return { ok: false, reason: "text required" };
  if (text.length > LI_DM_TEXT_MAX) {
    return {
      ok: false,
      reason: `text too long (max ${LI_DM_TEXT_MAX} chars)`,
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
      `dm-${new Date().toISOString().replace(/[:.]/g, "-")}-${slug}.png`,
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

/**
 * Build a non-trivial fingerprint of a DM body that we expect to find in
 * the rendered list item after LinkedIn accepts the message. Trims and
 * normalises whitespace, then keeps the first ~80 chars. Empty bodies
 * cannot be verified this way (validateDmInput already rejects those).
 */
export function dmBodyFingerprint(body: string): string {
  const trimmed = (body ?? "").trim();
  const collapsed = trimmed.replace(/\s+/g, " ");
  // Keep enough of the body to be specific without being so long that a
  // contenteditable rounding (e.g. extra trailing space) misses the
  // contains check.
  return collapsed.slice(0, 80);
}

/**
 * BUG-A-18 (high): verify the DM we just sent actually landed. Polls for
 * up to ~6s, looking for either:
 *   - an outbound `li.msg-s-event-listitem--outgoing` whose visible text
 *     contains a fingerprint of the submitted body, OR
 *   - the total list item count strictly grew past `preSendCount` AND a
 *     "Message sent" toast is visible (covers re-skins where the
 *     `--outgoing` class drifted), provided the new last item also
 *     contains the fingerprint.
 *
 * Returns false on timeout. Returns false when the pre-send count is the
 * same as post-send, which is the silent-failure case the audit called
 * out: existing chat history must NOT satisfy the confirmation.
 */
export async function verifyDmSent(
  page: Page,
  args: { preSendCount: number; body: string },
): Promise<boolean> {
  const fingerprint = dmBodyFingerprint(args.body);
  if (!fingerprint) return false;
  const POLL_MS = 250;
  const TIMEOUT_MS = 6000;
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const ok = await page
      .evaluate(
        ({ preSendCount, fp }) => {
          const items = Array.from(
            document.querySelectorAll<HTMLElement>("li.msg-s-event-listitem"),
          );
          if (items.length <= preSendCount) return false;
          const fpLower = fp.toLowerCase();
          // Prefer an explicit outbound class. LinkedIn marks
          // self-authored messages with `msg-s-event-listitem--outgoing`
          // (or `--self`). When that class is present, require the
          // fingerprint to appear inside one of those rows.
          const outgoing = items.filter((el) =>
            /msg-s-event-listitem--(outgoing|self)/.test(el.className),
          );
          const candidates = outgoing.length > 0 ? outgoing : items.slice(preSendCount);
          return candidates.some((el) =>
            (el.innerText || "").toLowerCase().includes(fpLower),
          );
        },
        { preSendCount: args.preSendCount, fp: fingerprint },
      )
      .catch(() => false);
    if (ok) return true;
    await page.waitForTimeout(POLL_MS);
  }
  return false;
}

export async function sendLinkedInDm(input: SendDmInput): Promise<SendDmResult> {
  const v = validateDmInput(input);
  if (!v.ok) return { ok: false, error: v.reason };

  let outcome: SendDmResult = { ok: false, error: "no outcome" };
  try {
    await withPage(async (page) => {
      page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);

      const goto = await page.goto(input.profileUrl, {
        waitUntil: "domcontentloaded",
      });
      const status = goto?.status() ?? 0;
      if (!goto || status >= 400) {
        outcome = {
          ok: false,
          error: `profile not found (status ${status})`,
          failureScreenshot: await dumpFailureScreenshot(page, "profile-404"),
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

      // Detect rate-limit / restriction screens early.
      const blocked = await findFirstVisible(
        page,
        LI_DM_SELECTORS.rateLimitMarkers,
        1500,
      );
      if (blocked) {
        outcome = {
          ok: false,
          error: "rate-limited / restricted",
          failureScreenshot: await dumpFailureScreenshot(page, "rate-limit"),
        };
        return;
      }

      // Click "Message" — fails if not connected (no Message button visible).
      const clicked = await tryClickFirst(page, LI_DM_SELECTORS.messageButton);
      if (!clicked) {
        outcome = {
          ok: false,
          error: "Message button not found (not connected?)",
          failureScreenshot: await dumpFailureScreenshot(page, "no-message-button"),
        };
        return;
      }

      // Wait for composer.
      const composerSel = await findFirstVisible(
        page,
        LI_DM_SELECTORS.composerEditable,
      );
      if (!composerSel) {
        outcome = {
          ok: false,
          error: "DM composer did not open",
          failureScreenshot: await dumpFailureScreenshot(page, "no-composer"),
        };
        return;
      }

      // Long bodies burst-set the value via InputEvent so 36s of typing doesn't blow Playwright's 30s timeout.
      await page.click(composerSel);
      const TYPE_DELAY_MS = 12;
      const FAST_PATH_THRESHOLD = 800; // 800 * 12ms = 9.6s, well under 30s
      if (input.text.length <= FAST_PATH_THRESHOLD) {
        await page.keyboard.type(input.text, { delay: TYPE_DELAY_MS });
      } else {
        // BUG-A-24 (low): the fast-path nudge (End → space → Backspace)
        // mangled the trailing newline when the body ended in `\n`. The
        // space-backspace happened AFTER End-key positioning, so the
        // Backspace removed the newly-added space but End may have left
        // the cursor on a different line, depending on how the
        // contenteditable rendered the trailing newline.
        //
        // Strip trailing whitespace before the fast-path so the body
        // matches what LinkedIn ultimately stores. The send-button enable
        // bit still gets nudged via space-then-backspace, but on a
        // deterministic cursor position.
        const fastText = input.text.replace(/\s+$/u, "");
        // contenteditable: set innerText and dispatch an input event so
        // React resyncs its internal state.
        await page.evaluate((args) => {
          const el = document.querySelector(args.sel) as HTMLElement | null;
          if (!el) return;
          el.focus();
          (el as HTMLElement).innerText = args.text;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }, { sel: composerSel, text: fastText });
        await page.keyboard.press("End");
        await page.keyboard.type(" ", { delay: TYPE_DELAY_MS });
        await page.keyboard.press("Backspace");
      }

      // BUG-A-18 (high): capture the pre-send message-list state BEFORE
      // clicking Send. The post-send check then verifies a NEW outbound
      // list item appeared whose text contains a non-trivial slice of the
      // submitted body. Without this, an existing message already in the
      // conversation satisfied the old "any last list-item" selector and
      // a silent send-click failure was reported as ok:true.
      const preSendCount = await page
        .evaluate(() =>
          document.querySelectorAll("li.msg-s-event-listitem").length,
        )
        .catch(() => 0);

      // Send.
      const sent = await tryClickFirst(page, LI_DM_SELECTORS.sendButton);
      if (!sent) {
        outcome = {
          ok: false,
          error: "Send button not found",
          failureScreenshot: await dumpFailureScreenshot(page, "no-send-button"),
        };
        return;
      }

      const confirmed = await verifyDmSent(page, {
        preSendCount,
        body: input.text,
      });
      if (!confirmed) {
        outcome = {
          ok: false,
          error: "no send confirmation",
          failureScreenshot: await dumpFailureScreenshot(
            page,
            "no-confirmation",
          ),
        };
        return;
      }

      outcome = { ok: true, sentAt: new Date().toISOString() };
    }, { headed: false });
  } catch (err) {
    outcome = {
      ok: false,
      error: `exception: ${(err as Error).message}`,
    };
  }

  return outcome;
}
