import type { Page } from "playwright";
import { withPage } from "@/lib/linkedin-bot/playwright-driver";
import { probeForCooldown, setCooldown } from "@/lib/linkedin-bot/cooldown";
import {
  LI_URLS,
  LI_WITHDRAW_SELECTORS,
} from "@/lib/linkedin-bot/linkedin-selectors";

export interface ConnectStep {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  ms: number;
  result: string;
  ts: string;
}

export interface ConnectPwResult {
  ok: boolean;
  note: string;
  profileUrl: string;
  turns: number;
  steps: ConnectStep[];
  startedAt: string;
  endedAt: string;
  error?: string;
}

export interface ConnectPwOpts {
  profileUrl: string;
  note?: string;
  dryRun?: boolean;
  signal?: AbortSignal;
  campaignSlug?: string;
  /** Random delay range for human-like pacing (ms). Default 350-1100. */
  thinkMinMs?: number;
  thinkMaxMs?: number;
}

const NAV_TIMEOUT_MS = 25_000;
const STEP_TIMEOUT_MS = 6_000;

class AbortError extends Error {
  constructor() {
    super("aborted");
    this.name = "AbortError";
  }
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AbortError();
}

export async function runLinkedInConnectPw(opts: ConnectPwOpts): Promise<ConnectPwResult> {
  const startedAt = new Date().toISOString();
  const steps: ConnectStep[] = [];
  const log = (tool: string, args: Record<string, unknown>, ok: boolean, msStart: number, result: string) => {
    steps.push({
      tool,
      args,
      ok,
      ms: Date.now() - msStart,
      result: result.slice(0, 240),
      ts: new Date().toISOString(),
    });
  };

  const think = () => randomDelay(opts.thinkMinMs ?? 350, opts.thinkMaxMs ?? 1100);

  if (opts.dryRun) {
    return {
      ok: true,
      note: "dry-run: would connect",
      profileUrl: opts.profileUrl,
      turns: 0,
      steps: [
        {
          tool: "dry_run",
          args: { profileUrl: opts.profileUrl, note: opts.note ?? null },
          ok: true,
          ms: 0,
          result: "skipped",
          ts: new Date().toISOString(),
        },
      ],
      startedAt,
      endedAt: new Date().toISOString(),
    };
  }

  let outcome: { ok: boolean; note: string } | null = null;
  let cooldownTriggered = false;
  // After Send is clicked the invite may register even on page-close; let verify finish, don't abort.
  let sendClicked = false;

  try {
    await withPage(async (page) => {
      page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);

      // Wire abort to page close so in-flight Playwright actions reject.
      // After sendClicked=true we DO NOT close — see fix above.
      const onAbort = () => {
        if (sendClicked) return;
        void page.close().catch(() => {});
      };
      opts.signal?.addEventListener("abort", onAbort);
      try {
        checkAbort(opts.signal);

        // Navigate.
        const t0 = Date.now();
        const goto = await page.goto(opts.profileUrl, { waitUntil: "domcontentloaded" });
        const status = goto?.status() ?? 0;
        log("goto", { url: opts.profileUrl }, !!goto && status < 400, t0, `status=${status} url=${page.url()}`);

        checkAbort(opts.signal);

        // Auth wall / login redirect = cooldown.
        const earlyProbe = await probeForCooldown(page);
        if (earlyProbe) {
          await setCooldown(earlyProbe.reason, { detail: earlyProbe.detail, durationMs: earlyProbe.durationMs, campaignSlug: opts.campaignSlug });
          cooldownTriggered = true;
          outcome = { ok: false, note: `cooldown:${earlyProbe.reason}` };
          return;
        }
        if (/\/login|\/uas|\/authwall/i.test(page.url())) {
          await setCooldown("checkpoint", { detail: `landed on ${page.url()}`, campaignSlug: opts.campaignSlug });
          cooldownTriggered = true;
          outcome = { ok: false, note: "not logged in (auth wall)" };
          return;
        }

        // Wait for top-card / main column.
        try {
          await page.waitForSelector("main, .scaffold-layout__main", { timeout: STEP_TIMEOUT_MS });
        } catch {
          /* keep going; some profiles have unusual DOM but still render */
        }
        await page.waitForTimeout(think());
        checkAbort(opts.signal);

        // Pending? Already connected? Out of network?
        const stateProbe = await probeProfileState(page);
        log("probe_state", {}, true, Date.now(), JSON.stringify(stateProbe));
        if (stateProbe.alreadyPending) {
          outcome = { ok: false, note: "already pending" };
          return;
        }
        if (stateProbe.alreadyConnected) {
          outcome = { ok: false, note: "already connected (1st)" };
          return;
        }
        if (stateProbe.outOfNetwork) {
          outcome = { ok: false, note: "out of network — InMail required" };
          return;
        }

        checkAbort(opts.signal);

        // Click Connect (direct).
        const t1 = Date.now();
        const vanityName = linkedInVanityName(opts.profileUrl);
        let clicked = await tryClickConnect(page, vanityName);
        log("click_connect_direct", {}, clicked, t1, clicked ? "clicked" : "not visible");

        // Fallback: Connect hidden under "More" / "More actions".
        if (!clicked) {
          checkAbort(opts.signal);
          const t2 = Date.now();
          const moreOpened = await tryClickMore(page, vanityName);
          log("click_more", {}, moreOpened, t2, moreOpened ? "menu opened" : "no More menu");
          if (moreOpened) {
            await page.waitForTimeout(think());
            checkAbort(opts.signal);
            const t3 = Date.now();
            // The opened menu lives in a page-level portal, not in topCard,
            // so re-running tryClickConnect (scoped to topCard) misses it.
            // Try the menuitem-scoped click first, fall back to top-card if
            // LinkedIn ever moves the Connect link back into the action row.
            clicked = await tryClickConnectInMenu(page);
            if (!clicked) {
              clicked = await tryClickConnect(page, vanityName);
            }
            log("click_connect_via_more", {}, clicked, t3, clicked ? "clicked" : "not in menu");
          }
        }

        if (!clicked) {
          // Re-probe — LinkedIn may have shown a soft-block here.
          const probe = await probeForCooldown(page);
          if (probe) {
            await setCooldown(probe.reason, { detail: probe.detail, durationMs: probe.durationMs, campaignSlug: opts.campaignSlug });
            cooldownTriggered = true;
            outcome = { ok: false, note: `cooldown:${probe.reason}` };
            return;
          }
          outcome = { ok: false, note: "Connect button not found" };
          return;
        }

        checkAbort(opts.signal);

        // Modal flow.
        await page.waitForTimeout(think());
        const modalResult = await handleConnectModal(
          page,
          opts.note?.trim() || undefined,
          log,
          think,
          opts.signal,
          () => { sendClicked = true; },
        );
        if (modalResult.cooldown) {
          await setCooldown(modalResult.cooldown.reason, {
            detail: modalResult.cooldown.detail,
            durationMs: modalResult.cooldown.durationMs,
            campaignSlug: opts.campaignSlug,
          });
          cooldownTriggered = true;
        }
        outcome = modalResult.outcome;
      } finally {
        opts.signal?.removeEventListener("abort", onAbort);
      }
    }, { headed: false });
  } catch (err) {
    if ((err as Error).name === "AbortError" || (err as Error).message === "aborted") {
      outcome = { ok: false, note: "aborted by stop" };
    } else {
      outcome = { ok: false, note: `exception: ${(err as Error).message}` };
    }
  }

  const endedAt = new Date().toISOString();
  try {
    const { appendEvent } = await import("@/server/audit");
    appendEvent({
      ts: Date.now(),
      kind: "li.connect",
      what: outcome?.ok
        ? `linkedin connect → ${opts.profileUrl}`
        : `linkedin connect failed (${outcome?.note ?? "?"}) → ${opts.profileUrl}`,
      actor: "claw",
      meta: {
        profileUrl: opts.profileUrl,
        ok: outcome?.ok ?? false,
        note: outcome?.note,
        cooldown: cooldownTriggered,
        campaignSlug: opts.campaignSlug,
        dryRun: Boolean(opts.dryRun),
      },
    });
  } catch {
    /* audit must not break connect */
  }
  return {
    ok: outcome?.ok ?? false,
    note: outcome?.note ?? "no outcome",
    profileUrl: opts.profileUrl,
    turns: 1,
    steps,
    startedAt,
    endedAt,
    error: cooldownTriggered ? "cooldown" : undefined,
  };
}

interface ProfileState {
  alreadyPending: boolean;
  alreadyConnected: boolean;
  outOfNetwork: boolean;
}

async function probeProfileState(page: Page): Promise<ProfileState> {
  return await page.evaluate(() => {
    const h1 = document.querySelector("main h1");
    const topCard = h1?.closest("section") ?? document.querySelector(".pv-top-card") ?? document.querySelector("main");
    const buttons = Array.from((topCard ?? document).querySelectorAll("button, a"));
    const labels = buttons.map((b) => (b.textContent ?? "").trim().toLowerCase()).filter(Boolean);
    return {
      alreadyPending: labels.some((t) => t === "pending" || t === "withdraw"),
      alreadyConnected: labels.some((t) => t === "message") && !labels.some((t) => t === "connect" || t === "follow"),
      outOfNetwork: labels.some((t) => t.includes("inmail") && !t.includes("free")),
    };
  });
}

/**
 * Click "Connect" inside an opened More-actions menu. The menu renders in
 * a page-level portal (not in the profile top-card), so the topCard-scoped
 * tryClickConnect cannot find it. Search at page scope for menuitem roles
 * and the visible Connect button inside the open overlay.
 */
async function tryClickConnectInMenu(page: Page): Promise<boolean> {
  const candidates = [
    page.getByRole("menuitem", { name: /^Connect$/i }).first(),
    page.getByRole("menuitem", { name: /Invite .* to connect/i }).first(),
    page.locator('div[role="menu"] [aria-label*="connect" i]').first(),
    page.locator('div[role="menu"] button:has-text("Connect")').first(),
    page.locator('div[aria-label*="More actions" i] [aria-label*="connect" i]').first(),
  ];
  for (const loc of candidates) {
    try {
      if (await loc.isVisible({ timeout: 1500 })) {
        await loc.click({ timeout: 3000 });
        return true;
      }
    } catch {
      /* try next */
    }
  }
  return false;
}

async function tryClickConnect(page: Page, vanityName?: string): Promise<boolean> {
  const topCard = profileActionSection(page, vanityName);
  if (vanityName) {
    try {
      const clickedProfileInvite = await clickProfileInviteAnchor(page, vanityName);
      if (clickedProfileInvite) return true;
    } catch {
      /* fall through to scoped button strategies */
    }
  }
  const candidates = [
    topCard.getByRole("button", { name: /^Connect$/i }).first(),
    topCard.getByRole("button", { name: /Invite .* to connect/i }).first(),
    topCard.locator('button[aria-label^="Invite"][aria-label*="connect" i]').first(),
    topCard.locator('a[aria-label^="Invite"][aria-label*="connect" i]').first(),
    topCard.locator('button[aria-label^="Connect"]').first(),
  ];
  for (const loc of candidates) {
    try {
      if (await loc.isVisible({ timeout: 1500 })) {
        await loc.click({ timeout: 3000 });
        return true;
      }
    } catch {
      /* try next */
    }
  }
  return false;
}

async function clickProfileInviteAnchor(page: Page, vanityName: string): Promise<boolean> {
  const beforeUrl = page.url();

  // BUG: LinkedIn's new profile layout exposes Connect as a
  // /preload/custom-invite/ anchor. Synthetic DOM clicks often
  // leave the page unchanged (no modal, no Pending), while a real pointer
  // click on the visible anchor opens the invite flow.
  const norm = (s: string): string => {
    try {
      return decodeURIComponent(s).toLowerCase();
    } catch {
      return s.toLowerCase();
    }
  };
  const targetNorm = norm(vanityName);
  const anchors = page.locator('a[href*="/preload/custom-invite/"]');
  const count = await anchors.count();
  let fallback: import("playwright").Locator | null = null;
  for (let i = 0; i < count; i += 1) {
    const loc = anchors.nth(i);
    const href = (await loc.getAttribute("href").catch(() => null)) ?? "";
    if (!norm(href).includes(`vanityname=${targetNorm}`)) continue;
    const visible = await loc.isVisible({ timeout: 500 }).catch(() => false);
    if (!visible) {
      fallback ??= loc;
      continue;
    }
    const top = await loc.evaluate((el) => el.getBoundingClientRect().top).catch(() => 0);
    if (top > 80) {
      await loc.click({ timeout: 3000 });
      await page.waitForTimeout(250);
      return true;
    }
    fallback ??= loc;
  }
  if (!fallback) return false;
  await fallback.click({ timeout: 3000 });
  await page.waitForTimeout(250);

  // Race: dialog appears OR navigation completes (load state). 1.5s budget
  // covers both observed paths; either way we report clicked=true and let
  // handleConnectModal probe the resulting page state.
  try {
    await Promise.race([
      page.waitForSelector('[role="dialog"]', { timeout: 1500 }),
      page.waitForLoadState("domcontentloaded", { timeout: 1500 }),
    ]);
  } catch {
    /* neither resolved in budget — handleConnectModal will still probe */
  }
  // If we navigated, give the new page a brief settle pause so a top-card
  // re-render or new modal can land before the caller probes.
  if (page.url() !== beforeUrl) {
    await page.waitForTimeout(400);
  }
  return true;
}

/* ────────────────────────── withdraw ────────────────────────── */

export interface WithdrawConnectResult {
  ok: boolean;
  found: boolean;
  dryRun: boolean;
  error?: string;
}

/**
 * Test seam matching `withPage` from playwright-driver. Lets unit tests
 * substitute a synthetic Page so the withdraw flow can be exercised
 * without launching a browser.
 */
export type WithdrawDriver = (
  fn: (page: Page) => Promise<WithdrawConnectResult>,
) => Promise<WithdrawConnectResult>;

let withdrawDriver: WithdrawDriver = (fn) => withPage(fn);

export function __setWithdrawDriver(next: WithdrawDriver): WithdrawDriver {
  const prev = withdrawDriver;
  withdrawDriver = next;
  return prev;
}

/**
 * BUG-A-11 (critical): wait until LinkedIn's manage-invitations page has
 * actually populated. Resolves true if any invite anchor (`main a[href*="/in/"]`)
 * is present OR an explicit empty-state marker is rendered. Resolves false on
 * timeout. We poll instead of `waitForSelector` so we can race two predicates.
 *
 * Budget is intentionally generous (15s) — the page is client-rendered and
 * sometimes hydrates over several seconds on slow networks; the cost of
 * waiting too long is far smaller than the cost of mis-marking pending
 * invites as withdrawn.
 */
async function waitForInvitationListSettled(page: Page): Promise<boolean> {
  const deadline = Date.now() + 15_000;
  const POLL_MS = 250;
  while (Date.now() < deadline) {
    try {
      const [anchors, emptyState] = await Promise.all([
        page.locator(LI_WITHDRAW_SELECTORS.invitationListAnchor).count(),
        page.locator(LI_WITHDRAW_SELECTORS.invitationListEmptyState).count(),
      ]);
      if (anchors > 0 || emptyState > 0) return true;
    } catch {
      /* navigation in progress; retry */
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return false;
}

/**
 * Pure synchronous helper: pick the first item from `buttons` whose
 * `isVisible()` predicate returns true. Returns `undefined` when none
 * match. Used by tests (sync mocks) and by `firstClickableLocator` (async
 * Playwright variant below).
 *
 * BUG_AUDIT #080: the old row-level click path used `count() > 0` which
 * matched hidden stale DOM buttons. Routing through this helper ensures
 * only visible buttons are selected.
 */
export function pickClickableButton<T extends { isVisible: () => boolean }>(
  buttons: T[],
): T | undefined {
  return buttons.find((b) => b.isVisible());
}

async function firstClickableLocator(
  scope: import("playwright").Locator,
  selectors: readonly string[],
): Promise<import("playwright").Locator | null> {
  for (const sel of selectors) {
    const loc = scope.locator(sel).first();
    try {
      // BUG_AUDIT #080: use isVisible() instead of count() > 0 so hidden
      // stale DOM buttons (LinkedIn often leaves ghost rows) are skipped.
      if (await loc.isVisible({ timeout: 1000 })) return loc;
    } catch {
      /* try next selector */
    }
  }
  return null;
}

/**
 * Drive Playwright to withdraw a single sent invite from LinkedIn's
 * "manage invitations" page. Idempotent — if the invite isn't visible
 * (e.g., already withdrawn or accepted), returns `{ ok: true, found: false }`
 * so callers can mark the row settled without retrying.
 *
 * Selector volatility: we look up the row by anchor href fragment
 * (matches LinkedIn's permanent /in/<vanity> URL shape) then walk to the
 * enclosing <li> for the per-row Withdraw button. If LinkedIn re-skins
 * the row, update `LI_WITHDRAW_SELECTORS` in `linkedin-selectors.ts`.
 */
export async function withdrawConnect(opts: {
  profileUrl: string;
  dryRun?: boolean;
}): Promise<WithdrawConnectResult> {
  const dryRun = !!opts.dryRun;
  const vanity = linkedInVanityName(opts.profileUrl);
  if (!vanity) {
    return {
      ok: false,
      found: false,
      dryRun,
      error: "could not parse vanity from profileUrl",
    };
  }
  try {
    return await withdrawDriver(async (page) => {
      page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
      await page.goto(LI_URLS.manageSentInvitations, {
        waitUntil: "domcontentloaded",
      });
      // BUG-A-12 (critical): if LinkedIn redirected us to login / authwall /
      // checkpoint, the profile anchor will never appear. Returning
      // {found:false} would let callers stamp pending invites as withdrawn
      // when in fact we never touched LinkedIn. Detect the redirect and
      // surface a distinct error so callers leave state alone.
      const finalUrl = page.url();
      if (/\/login|\/uas|\/authwall|\/checkpoint/i.test(finalUrl)) {
        return {
          ok: false,
          found: false,
          dryRun,
          error: `redirected to login/auth page (${finalUrl})`,
        };
      }
      // BUG-A-11 (critical): the manage-invitations page is client-rendered
      // and frequently has no rows in the DOM at `domcontentloaded`. Counting
      // the profile anchor immediately would treat a still-hydrating list as
      // "invite already gone". Wait for the list to settle — either at least
      // one /in/ anchor renders, or an empty-state marker appears — before
      // we trust a zero-count result.
      const listLoaded = await waitForInvitationListSettled(page);
      if (!listLoaded) {
        return {
          ok: false,
          found: false,
          dryRun,
          error: "invitation list did not load",
        };
      }
      const profileLink = page
        .locator(LI_WITHDRAW_SELECTORS.profileAnchorByVanity(vanity))
        .first();
      const found = (await profileLink.count()) > 0;
      if (!found) return { ok: true, found: false, dryRun };
      if (dryRun) return { ok: true, found: true, dryRun: true };
      const row = profileLink.locator(LI_WITHDRAW_SELECTORS.rowAncestorXpath).first();
      const rowWithdrawBtn = await firstClickableLocator(
        row,
        LI_WITHDRAW_SELECTORS.rowWithdrawButton,
      );
      if (!rowWithdrawBtn) {
        return {
          ok: false,
          found: true,
          dryRun: false,
          error: "row Withdraw button not found",
        };
      }
      await rowWithdrawBtn.click({ timeout: STEP_TIMEOUT_MS });
      // BUG-A-11 (medium): wait for the confirm dialog to actually appear
      // before searching for its Withdraw button. Otherwise we could match
      // a stale dialog still in the DOM from a previous sweep, or a
      // sibling "Withdraw application" widget on the page. Scope to the
      // most-recently-opened dialog (last role=dialog with aria-modal=true)
      // and require visibility, not just count > 0.
      try {
        await page.waitForSelector("div[role='dialog'][aria-modal='true']", {
          state: "visible",
          timeout: STEP_TIMEOUT_MS,
        });
      } catch {
        return {
          ok: false,
          found: true,
          dryRun: false,
          error: "confirm dialog did not open after row Withdraw click",
        };
      }
      // Use the LAST dialog so a stale dialog from a previous interaction
      // (somehow still present in the DOM) doesn't capture our click.
      const dialogScope = page
        .locator("div[role='dialog'][aria-modal='true']")
        .last();
      const confirmBtn = await firstClickableLocator(
        dialogScope,
        LI_WITHDRAW_SELECTORS.confirmWithdrawButton,
      );
      if (!confirmBtn) {
        return {
          ok: false,
          found: true,
          dryRun: false,
          error: "confirm dialog Withdraw button not found in active dialog",
        };
      }
      // Verify visibility (not just count) before clicking.
      try {
        if (!(await confirmBtn.isVisible({ timeout: 1500 }))) {
          return {
            ok: false,
            found: true,
            dryRun: false,
            error: "confirm dialog Withdraw button not visible",
          };
        }
      } catch {
        return {
          ok: false,
          found: true,
          dryRun: false,
          error: "confirm dialog Withdraw button visibility probe threw",
        };
      }
      await confirmBtn.click({ timeout: STEP_TIMEOUT_MS });
      // [BUG_AUDIT #030] Verify the invite row actually disappeared
      // before stamping success. Pre-fix the function returned ok=true
      // immediately after the confirm click; if LinkedIn surfaced an
      // unexpected modal (e.g. "Are you sure?", a soft block, an error
      // toast that left the row in place), the campaign state was
      // marked withdrawn while the invite was still pending.
      //
      // Strategy: wait for the confirm dialog to close, then re-query
      // the per-row anchor by vanity. If the anchor is still present
      // after a short settle window, treat the withdraw as failed so
      // the sweep does not mutate local state for a phantom success.
      try {
        await page.waitForSelector("div[role='dialog'][aria-modal='true']", {
          state: "hidden",
          timeout: STEP_TIMEOUT_MS,
        });
      } catch {
        // Dialog still visible — withdraw probably did not commit.
        return {
          ok: false,
          found: true,
          dryRun: false,
          error: "withdraw confirm dialog did not close after click — assuming failure",
        };
      }
      // Give the list a beat to re-render, then re-check the anchor.
      try {
        await page.waitForTimeout(400);
        const stillThere = await page
          .locator(LI_WITHDRAW_SELECTORS.profileAnchorByVanity(vanity))
          .count();
        if (stillThere > 0) {
          return {
            ok: false,
            found: true,
            dryRun: false,
            error: "invitation row still present after withdraw click — verification failed",
          };
        }
      } catch {
        // Re-query failed (page navigated, browser closed) — be conservative.
        return {
          ok: false,
          found: true,
          dryRun: false,
          error: "could not verify invitation row removal after withdraw click",
        };
      }
      return { ok: true, found: true, dryRun: false };
    });
  } catch (err) {
    return {
      ok: false,
      found: false,
      dryRun,
      error: (err as Error).message,
    };
  }
}

function linkedInVanityName(profileUrl: string): string | undefined {
  try {
    const url = new URL(profileUrl);
    const match = url.pathname.match(/\/in\/([^/]+)/i);
    return match?.[1] ? decodeURIComponent(match[1]) : undefined;
  } catch {
    const match = profileUrl.match(/linkedin\.com\/in\/([^/?#]+)/i);
    return match?.[1] ? decodeURIComponent(match[1]) : undefined;
  }
}

function profileActionSection(page: Page, vanityName?: string) {
  // BUG-A-43 (high): the previous selector only required the section to
  // contain an `a[href*="/in/${vanityName}"]` anchor. "People also viewed"
  // and other suggested-connection cards on the same profile can include
  // the same vanity slug in a sibling section, and `.first()` would then
  // pick the wrong one — sending a Connect to the wrong profile.
  //
  // Scope to the top-card structurally:
  //   1. Prefer `.pv-top-card` (LinkedIn's stable class for the profile
  //      top card) when present.
  //   2. Otherwise require BOTH an h1 (only the top card has one) AND
  //      the vanity anchor in the same section.
  //   3. Fall back to the original h1-only filter when no vanity is known.
  if (vanityName) {
    const anchor = LI_WITHDRAW_SELECTORS.profileAnchorByVanity(vanityName);
    const pvTopCard = page
      .locator("main .pv-top-card")
      .filter({ has: page.locator(anchor) })
      .first();
    return page
      .locator("main section")
      .filter({ has: page.locator(anchor) })
      .filter({ has: page.locator("h1") })
      .first()
      .or(pvTopCard);
  }
  return page.locator("main section").filter({ has: page.locator("h1") }).first();
}

async function tryClickMore(page: Page, vanityName?: string): Promise<boolean> {
  if (vanityName) {
    const scoped = profileActionSection(page, vanityName)
      .locator('button[aria-label="More"], button[aria-label="More actions"]')
      .first();
    try {
      if (await scoped.isVisible({ timeout: 1500 })) {
        await scoped.click({ timeout: 3000 });
        await page.waitForTimeout(400);
        return true;
      }
    } catch {
      /* fall back to global strategies */
    }
  }
  const candidates = [
    page.getByRole("button", { name: /^More( actions)?$/i }).first(),
    page.locator('button[aria-label="More actions"]').first(),
    page.locator('button[aria-label*="More" i]').first(),
  ];
  for (const loc of candidates) {
    try {
      if (await loc.isVisible({ timeout: 1500 })) {
        await loc.click({ timeout: 3000 });
        await page.waitForTimeout(400);
        return true;
      }
    } catch {
      /* try next */
    }
  }
  return false;
}

interface ModalResult {
  outcome: { ok: boolean; note: string };
  cooldown?: { reason: import("@/lib/linkedin-bot/cooldown").CooldownReason; detail: string; durationMs?: number };
}

async function handleConnectModal(
  page: Page,
  note: string | undefined,
  log: (tool: string, args: Record<string, unknown>, ok: boolean, msStart: number, result: string) => void,
  think: () => number,
  signal?: AbortSignal,
  onSendClick?: () => void,
): Promise<ModalResult> {
  // Wait for a modal/dialog to appear. LinkedIn uses several variants.
  const dialog = page.getByRole("dialog").first();
  let dialogVisible = false;
  try {
    dialogVisible = await dialog.isVisible({ timeout: 3000 });
  } catch {
    dialogVisible = false;
  }

  if (!dialogVisible) {
    // No modal — Connect may have sent a direct invite (rare). Verify Pending.
    await page.waitForTimeout(think());
    const state = await probeProfileState(page);
    if (state.alreadyPending) return { outcome: { ok: true, note: "sent (no modal)" } };
    // Probe for a soft cooldown.
    const probe = await probeForCooldown(page);
    if (probe) {
      return {
        outcome: { ok: false, note: `cooldown:${probe.reason}` },
        cooldown: probe,
      };
    }
    // BUG-A-22 (low): give the operator some forensic info instead of a
    // bare "no modal, no pending state" — capture the page URL + title
    // and a tiny body fingerprint so they can correlate with what
    // LinkedIn was showing at the time. Without this, recurring
    // mystery-failure rows offer no diagnostic.
    let fingerprint = "";
    try {
      fingerprint = await page.evaluate(() => {
        const u = location.href;
        const t = (document.title || "").slice(0, 80);
        const body = (document.body?.innerText || "").slice(0, 160).replace(/\s+/g, " ").trim();
        return `url=${u} title="${t}" body~="${body}"`;
      });
    } catch {
      /* page may have closed */
    }
    return {
      outcome: {
        ok: false,
        note: fingerprint
          ? `no modal, no pending state · ${fingerprint}`
          : "no modal, no pending state",
      },
    };
  }

  // Detect "weekly invite limit" inside the dialog.
  let dialogText = "";
  try {
    dialogText = (await dialog.innerText({ timeout: 2000 })).slice(0, 4000);
  } catch {
    /* swallow */
  }
  const lower = dialogText.toLowerCase();
  // BUG-A-37 (medium): the original detection only matched English text. A
  // LinkedIn account that defaults to non-en (travel cookie, regional auth)
  // silently misses every cooldown / captcha probe and slams Send into a
  // soft-block. Keep the fast English heuristics, but ALSO probe for
  // structural / language-neutral DOM evidence (recaptcha iframes, identity
  // verification widget classes, dialog-level disabled CTAs) so non-English
  // sessions still trip the cooldown branch.
  let structuralCaptcha = false;
  try {
    structuralCaptcha = await page.evaluate(() => {
      const recaptcha = document.querySelector(
        "iframe[src*='recaptcha'], iframe[src*='challenge'], iframe[src*='checkpoint']",
      );
      const verifyWidget = document.querySelector(
        "[class*='challenge'], [class*='captcha'], [data-test-checkpoint]",
      );
      return !!recaptcha || !!verifyWidget;
    });
  } catch {
    /* page may have closed; ignore */
  }
  if (lower.includes("weekly invitation limit") || lower.includes("weekly invite limit")) {
    return {
      outcome: { ok: false, note: "cooldown:weekly_invite_limit" },
      cooldown: {
        reason: "weekly_invite_limit",
        detail: "modal showed weekly invite limit",
      },
    };
  }
  if (
    structuralCaptcha ||
    lower.includes("verify your identity") ||
    lower.includes("captcha")
  ) {
    return {
      outcome: { ok: false, note: "cooldown:captcha" },
      cooldown: {
        reason: "captcha",
        detail: structuralCaptcha
          ? "structural captcha/challenge widget detected"
          : "verification dialog",
      },
    };
  }

  // track whether the note was actually filled. Previously a
  // textarea-fill exception was logged but the flow continued to click
  // Send and reported "sent with note" even though no note text reached
  // LinkedIn — personalized outreach silently sent as a blank connect
  // request, with the audit trail claiming it had the note.
  let noteFilled = false;
  if (note) {
    const t0 = Date.now();
    const addNoteBtn = dialog.getByRole("button", { name: /Add a (free )?note|Add a note/i }).first();
    try {
      if (await addNoteBtn.isVisible({ timeout: 1500 })) {
        await addNoteBtn.click({ timeout: 3000 });
        log("click_add_note", {}, true, t0, "opened note");
        await page.waitForTimeout(think());
        const textarea = dialog.locator("textarea, [contenteditable=true]").first();
        await textarea.fill(note, { timeout: 4000 });
        noteFilled = true;
        log("type_note", { noteLength: note.length }, true, Date.now(), "filled");
        await page.waitForTimeout(think());
      } else {
        log("click_add_note", {}, false, t0, "Add a note not visible");
      }
    } catch (err) {
      log("click_add_note", {}, false, t0, (err as Error).message);
    }
    if (!noteFilled) {
      // Refuse to fall through to a blank connect-without-note when the
      // caller asked for a personalized note. Returning an explicit
      // failure surfaces this in the campaign log so the operator can
      // requeue with `--connect-only` or fix the selector drift.
      return {
        outcome: {
          ok: false,
          note: "note requested but textarea fill failed; not sending blank invite",
        },
      };
    }
  }

  // Final abort check before the irreversible Send click — once we click,
  // LinkedIn dispatches the invite even if we close the page after (#6).
  if (signal?.aborted) {
    return { outcome: { ok: false, note: "aborted before send click" } };
  }

  // Click Send / Send invitation / Send without a note.
  const sendButton = await firstVisible(dialog, [
    dialog.getByRole("button", { name: /^Send$/i }).first(),
    dialog.getByRole("button", { name: /Send invitation/i }).first(),
    dialog.getByRole("button", { name: /Send without a note/i }).first(),
    dialog.getByRole("button", { name: /^Done$/i }).first(),
  ]);
  if (!sendButton) {
    return { outcome: { ok: false, note: "send button not found in modal" } };
  }
  const t1 = Date.now();
  try {
    await sendButton.click({ timeout: 4000 });
  } catch (err) {
    return { outcome: { ok: false, note: `send click failed: ${(err as Error).message}` } };
  }
  // Notify caller that the irreversible click happened so the abort handler stops closing the page mid-RPC.
  onSendClick?.();
  log("click_send", {}, true, t1, "clicked");

  await page.waitForTimeout(think());
  // Verify outcome. BUG-A-14 (high): previously we returned ok:true when no
  // Pending state appeared and no English cooldown markers were visible.
  // LinkedIn can fail to send for many reasons (disabled CTA, inline
  // validation, transient modal error, network failure, non-English cooldown
  // strings, DOM drift) without rendering one of the probed cooldown
  // strings. Marking those rows "sent" burns the row and wires acceptance
  // polling to an invite that was never sent. Require positive evidence of
  // success: either the alreadyPending state surfaces, or a durable LinkedIn
  // confirmation toast appears. Otherwise return an ambiguous failure so
  // the campaign can retry / requeue rather than commit to a phantom send.
  const PENDING_RETRIES = 4;
  const PENDING_BACKOFF_MS = 600;
  for (let i = 0; i < PENDING_RETRIES; i += 1) {
    const state = await probeProfileState(page);
    if (state.alreadyPending) {
      return { outcome: { ok: true, note: noteFilled ? "sent with note" : "sent" } };
    }
    // Surface "Invitation sent" / "Your invitation was sent" toast as a
    // durable confirmation. The dialog usually closes after a successful
    // send, so we look at the page-level live region.
    let confirmed = false;
    try {
      confirmed = await page
        .locator(
          'div[aria-live="polite"]:has-text("Invitation sent"), ' +
            'div[aria-live="polite"]:has-text("invitation was sent"), ' +
            'div[role="alert"]:has-text("Invitation sent")',
        )
        .first()
        .isVisible({ timeout: 600 });
    } catch {
      confirmed = false;
    }
    if (confirmed) {
      return { outcome: { ok: true, note: noteFilled ? "sent with note" : "sent" } };
    }
    if (i < PENDING_RETRIES - 1) {
      await page.waitForTimeout(PENDING_BACKOFF_MS);
    }
  }
  // Inspect for any post-send cooldown nag.
  const probe = await probeForCooldown(page);
  if (probe) {
    return { outcome: { ok: false, note: `cooldown:${probe.reason}` }, cooldown: probe };
  }
  // No Pending state, no confirmation toast, no cooldown — treat as
  // ambiguous failure rather than fabricating a sent stamp. The campaign
  // will surface this row for the operator to inspect / retry.
  return {
    outcome: {
      ok: false,
      note: noteFilled
        ? "send unverified (no pending state, no confirmation)"
        : "send unverified (no pending state, no confirmation)",
    },
  };
}

async function firstVisible(
  scope: import("playwright").Locator,
  candidates: import("playwright").Locator[],
): Promise<import("playwright").Locator | null> {
  void scope;
  for (const c of candidates) {
    try {
      if (await c.isVisible({ timeout: 1000 })) return c;
    } catch {
      /* try next */
    }
  }
  return null;
}

function randomDelay(min: number, max: number): number {
  return Math.floor(min + Math.random() * Math.max(1, max - min));
}
