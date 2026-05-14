import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { withPage } from "@/lib/linkedin-bot/playwright-driver";
import { probeForCooldown, setCooldown } from "@/lib/linkedin-bot/cooldown";
import { notify } from "@/lib/linkedin-bot/notify";
import { withFileLock, atomicWriteJson } from "@/lib/file-lock";
import { mutateTargets, readTargets, type TargetRow } from "@/lib/campaigns/targets";
import { listCampaigns } from "@/lib/campaigns/list";
import { env } from "@/lib/env";

const STATE_DIR = join(env.HOME, ".openclaw", "dashboard", "linkedin");
const STATE_FILE = join(STATE_DIR, "acceptance-state.json");

export interface AcceptanceState {
  perTarget: Record<
    string,
    {
      slug: string;
      name: string;
      profileUrl: string;
      lastStatus: "pending" | "accepted" | "withdrawn" | "unknown";
      firstSeenPendingAt?: string;
      acceptedAt?: string;
      withdrawnAt?: string;
      withdrawnReason?: string;
      lastSeenAt: string;
    }
  >;
  pendingDigest: Array<{
    slug: string;
    name: string;
    profileUrl: string;
    acceptedAt: string;
  }>;
  lastDigestAt?: string;
  lastPollAt?: string;
}

const EMPTY_STATE: AcceptanceState = { perTarget: {}, pendingDigest: [] };

/**
 * BUG-A-13 (high): canonicalize a LinkedIn profile URL so the watch map
 * keys (from CSV) and the scraped pendingProfileUrls (from the rendered
 * page) collide on the same shape. Without this, a CSV row like
 * `https://www.linkedin.com/in/foo` (no trailing slash) never matches
 * the rendered href `https://www.linkedin.com/in/foo/` and the row gets
 * mis-flipped to "accepted" on the very first poll.
 *
 * Normalizations applied:
 *   - lowercase host
 *   - drop fragment + query string
 *   - drop trailing slash from /in/<vanity>
 *   - rewrite locale subdomains (uk., fr., de., …) to www.linkedin.com
 *   - URL-decode the vanity portion
 *
 * Returns the input untouched if URL parsing fails — so genuinely
 * malformed CSV rows still flow through and surface in the watch map
 * (where they'll simply never collide with anything scraped).
 */
export function canonicalizeProfileUrl(input: string): string {
  if (!input) return input;
  const trimmed = input.trim();
  if (!trimmed) return trimmed;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return trimmed;
  }
  if (!/linkedin\.com$/i.test(u.hostname)) return trimmed;
  // Rewrite any non-www linkedin subdomain (uk., fr., …) to www.
  u.hostname = "www.linkedin.com";
  u.protocol = "https:";
  u.port = "";
  u.search = "";
  u.hash = "";
  // Lower-case + decode the path; drop a trailing slash on /in/<vanity>.
  let path: string;
  try {
    path = decodeURIComponent(u.pathname);
  } catch {
    path = u.pathname;
  }
  if (/^\/in\/[^/]+\/$/i.test(path)) path = path.replace(/\/$/, "");
  u.pathname = path;
  return u.toString();
}

function canonicalizePerTarget(
  perTarget: AcceptanceState["perTarget"],
): AcceptanceState["perTarget"] {
  const out: AcceptanceState["perTarget"] = {};
  for (const [key, entry] of Object.entries(perTarget)) {
    const canon = canonicalizeProfileUrl(entry.profileUrl || key);
    const existing = out[canon];
    // If two old keys collapse to the same canonical URL, prefer the entry
    // with the most recent lastSeenAt so we don't lose timing data.
    if (!existing || (entry.lastSeenAt ?? "") > (existing.lastSeenAt ?? "")) {
      out[canon] = { ...entry, profileUrl: canon };
    }
  }
  return out;
}

export interface AcceptanceResponseShape {
  counts: { pending: number; accepted: number; unknown: number; withdrawn: number };
  pendingDigestSize: number;
  lastPollAt: string | null;
  lastDigestAt: string | null;
  perTarget?: AcceptanceState["perTarget"];
}

/**
 * Pure shaping helper for the GET /api/linkedin/acceptance route — kept out of
 * the route handler so it can be unit-tested without booting the dashboard.
 *
 * Default response is unchanged from the historical shape (counts +
 * digest-size + timestamps). Pass `includePerTarget: true` to expose the full
 * per-target map for the Current Outgoing tab.
 */
export function buildAcceptanceResponse(
  state: AcceptanceState,
  opts: { includePerTarget: boolean },
): AcceptanceResponseShape {
  const counts = { pending: 0, accepted: 0, unknown: 0, withdrawn: 0 };
  for (const entry of Object.values(state.perTarget)) {
    counts[entry.lastStatus] = (counts[entry.lastStatus] ?? 0) + 1;
  }
  const base: AcceptanceResponseShape = {
    counts,
    pendingDigestSize: state.pendingDigest.length,
    lastPollAt: state.lastPollAt ?? null,
    lastDigestAt: state.lastDigestAt ?? null,
  };
  if (opts.includePerTarget) base.perTarget = state.perTarget;
  return base;
}

export async function readAcceptanceState(): Promise<AcceptanceState> {
  try {
    const raw = await fs.readFile(STATE_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<AcceptanceState>;
    return {
      // BUG-A-13: re-key perTarget through canonicalizeProfileUrl so old
      // state files written with non-canonical URL strings collapse onto
      // the canonical shape used by the watch map and pendingProfileUrls.
      perTarget: canonicalizePerTarget(parsed.perTarget ?? {}),
      pendingDigest: parsed.pendingDigest ?? [],
      lastDigestAt: parsed.lastDigestAt,
      lastPollAt: parsed.lastPollAt,
    };
  } catch {
    return { ...EMPTY_STATE, perTarget: {}, pendingDigest: [] };
  }
}

export interface PollAcceptanceResult {
  ok: boolean;
  pendingScraped: number;
  newlyAccepted: number;
  newlyWithdrawn: number;
  note: string;
  startedAt: string;
  endedAt: string;
}

export interface ApplyPendingInviteArgs {
  slug: string;
  name: string;
  profileUrl: string;
  now: string;
}

export function applyPendingInvite(
  state: AcceptanceState,
  args: ApplyPendingInviteArgs,
): { state: AcceptanceState; changed: boolean } {
  const profileUrl = canonicalizeProfileUrl(args.profileUrl);
  const previous = state.perTarget[profileUrl];
  if (previous?.lastStatus === "accepted") {
    return { state, changed: false };
  }
  const nextEntry: AcceptanceState["perTarget"][string] = {
    slug: args.slug,
    name: args.name || previous?.name || profileUrl,
    profileUrl,
    lastStatus: "pending",
    firstSeenPendingAt:
      previous?.lastStatus === "pending"
        ? previous.firstSeenPendingAt ?? args.now
        : args.now,
    lastSeenAt: args.now,
  };
  const nextState: AcceptanceState = {
    ...state,
    perTarget: {
      ...state.perTarget,
      [profileUrl]: nextEntry,
    },
  };
  return { state: nextState, changed: true };
}

/**
 * Poll LinkedIn's "sent invitations" page and reconcile against per-campaign
 * targets. Anyone we previously saw pending and is no longer in the sent list
 * is presumed accepted.
 */
export async function pollAcceptance(): Promise<PollAcceptanceResult> {
  const startedAt = new Date().toISOString();

  const campaigns = await listCampaigns();
  const watch: Map<string, Array<{ slug: string; name: string; row: TargetRow }>> = new Map();
  // BUG-A-25 (low): parallelize readTargets — with 100 campaigns and a slow
  // disk the previous serial loop was the dominant pre-Playwright cost and
  // could push the poll deadline past LinkedIn's idle timeout in pathological
  // cases. Promise.all keeps order via the campaigns[] index.
  const allTargets = await Promise.all(campaigns.map((c) => readTargets(c.slug)));
  for (let ci = 0; ci < campaigns.length; ci += 1) {
    const c = campaigns[ci]!;
    const targets = allTargets[ci]!;
    for (const r of targets.rows) {
      const raw = r.profile_url.trim();
      if (!raw) continue;
      const status = r.extra.status;
      // BUG-A-48 (medium): the previous filter only watched rows with
      // status="sent" or "dry-run". The CLI script writes "success"
      // (alias for sent) and "attempted" (post-send unverified) too —
      // those rows were silently excluded from the watch map and never
      // reconciled, so even a successful CLI sender's targets were
      // invisible to the poller. Treat any successful-send status as
      // watchable.
      //
      // BUG-A-5 (medium): "blocked" is intentionally terminal and is
      // EXCLUDED from the watch map — the connect attempt was blocked
      // by LinkedIn (rate-limit, friend-only, no Connect button, etc.)
      // so no invite was ever sent, meaning there is nothing to
      // reconcile and no acceptance event will ever fire. Same for
      // "error". Documenting this so the prior comment ("blocked too")
      // doesn't mislead a future reader into thinking the filter is
      // wrong — it is not. Sender callers that want the row reconciled
      // must rewrite the status to a successful-send status before the
      // next poll.
      if (
        status !== "sent" &&
        status !== "dry-run" &&
        status !== "success" &&
        status !== "attempted"
      )
        continue;
      // BUG-A-13: canonicalize so trailing-slash / query / locale-subdomain
      // CSV variants collide with the rendered href shape from LinkedIn.
      const url = canonicalizeProfileUrl(raw);
      const entries = watch.get(url) ?? [];
      entries.push({ slug: c.slug, name: r.name || url, row: r });
      watch.set(url, entries);
    }
  }

  if (watch.size === 0) {
    // previously read outside the lock and
    // wrote a stale snapshot, which could resurrect already-sent digest
    // items if `sendAcceptanceDigest()` cleared `pendingDigest` between
    // the read and the write. Hold the lock across the entire
    // read-mutate-write.
    await withFileLock(STATE_FILE, async () => {
      const state = await readAcceptanceState();
      state.lastPollAt = new Date().toISOString();
      await fs.mkdir(STATE_DIR, { recursive: true });
      await atomicWriteJson(STATE_FILE, state);
    });
    return {
      ok: true,
      pendingScraped: 0,
      newlyAccepted: 0,
      newlyWithdrawn: 0,
      note: "no targets to watch",
      startedAt,
      endedAt: new Date().toISOString(),
    };
  }

  let pendingProfileUrls = new Set<string>();
  let scrapeNote = "";
  let scrapeOk = false;
  // [BUG_AUDIT #032] true when the scrape stopped at MAX_SCROLLS without
  // proving end-of-list. In that case we keep all previously-pending rows
  // as still-pending (refuse to false-accept rows that may live past the
  // scrolled-through window).
  let partialScrape = false;

  try {
    pendingProfileUrls = await withPage(async (page) => {
      page.setDefaultNavigationTimeout(25_000);
      await page.goto("https://www.linkedin.com/mynetwork/invitation-manager/sent/", {
        waitUntil: "domcontentloaded",
      });
      await page.waitForTimeout(2_000);

      const probe = await probeForCooldown(page);
      if (probe) {
        await setCooldown(probe.reason, { detail: probe.detail, durationMs: probe.durationMs });
        scrapeNote = `cooldown:${probe.reason}`;
        return new Set<string>();
      }
      if (/\/login|\/uas|\/authwall/i.test(page.url())) {
        scrapeNote = "not logged in";
        return new Set<string>();
      }

      // BUG-A-51 (medium): the previous loop broke as soon as a single
      // post-scroll scrape produced no new URLs. With LinkedIn's virtual
      // scroll, scrolling REMOVES off-screen rows from the DOM, so the
      // post-scroll batch may have rows we already saw plus new rows
      // further down — but if the new rows are also already in `seen`
      // (rare but possible during catch-up), the loop exits early and
      // misses anything past page ~24. Require N consecutive empty
      // batches before declaring end-of-list, and bump the iteration cap
      // so accounts with 50+ pending invites still drain.
      const seen = new Set<string>();
      // BUG: LinkedIn's current sent-invitation page scrolls inside <main>,
      // not the document body. page.mouse.wheel() can leave the list pinned
      // at the first 10 rows, which makes Current Outgoing wildly undercount
      // and can mis-reconcile seeded pending rows. Scroll the actual list
      // container and allow enough passes for accounts with hundreds of
      // pending invites.
      const MAX_SCROLLS = 80;
      const REQUIRED_EMPTY_PASSES = 3;
      let consecutiveEmpty = 0;
      // [BUG_AUDIT #032] Track whether we proved end-of-list (via
      // consecutive-empty batches) vs hit the iteration cap. Reconciling
      // pending → accepted from a CAP-CAPPED scrape would falsely accept
      // every pending invite that lives past page ~12. Only accept rows
      // when we have positive evidence the row is gone (end-of-list
      // proven AND row absent from `seen`).
      let endOfListProven = false;
      for (let i = 0; i < MAX_SCROLLS; i += 1) {
        const batch = await scrapeSentInvites(page);
        for (const u of batch) seen.add(u);
        const before = seen.size;
        const didScroll = await scrollSentInvitesList(page);
        await page.waitForTimeout(didScroll ? 750 : 900);
        const batch2 = await scrapeSentInvites(page);
        for (const u of batch2) seen.add(u);
        if (seen.size === before) {
          consecutiveEmpty += 1;
          if (consecutiveEmpty >= REQUIRED_EMPTY_PASSES) {
            endOfListProven = true;
            break;
          }
        } else {
          consecutiveEmpty = 0;
        }
      }
      scrapeOk = true;
      // [BUG_AUDIT #032] Stash the partial-vs-complete signal in the
      // scrapeNote so the audit trail records which scrapes are safe
      // to reconcile from. The reconciliation loop below also reads
      // this via `partialScrape`.
      partialScrape = !endOfListProven;
      scrapeNote = `pending=${seen.size}${partialScrape ? " (partial: cap reached without end-of-list proof)" : ""}`;
      return seen;
    });
  } catch (err) {
    scrapeNote = `error: ${(err as Error).message}`;
  }

  // BUG-A-1 (critical): scroll loop can complete with seen.size===0 when LinkedIn
  // re-skins the /in/ selector or the lazy-load never hydrates — the reconciliation
  // would then flip every previously-pending target to "accepted". Refuse to
  // reconcile when zero anchors were scraped AND the prior state contains pending
  // entries — there is no plausible case where every pending invite resolves in a
  // single poll, so an empty scrape against a non-empty pending state is
  // structurally a failure, not an "all accepted" event.
  if (scrapeOk && pendingProfileUrls.size === 0) {
    const preState = await readAcceptanceState();
    const previouslyPending = Object.values(preState.perTarget).filter(
      (e) => e.lastStatus === "pending",
    ).length;
    if (previouslyPending > 0) {
      scrapeOk = false;
      scrapeNote = `blank-scrape: zero pending anchors but ${previouslyPending} previously-pending in state`;
    }
  }

  // On scrape failure (cooldown, auth wall, captcha, throw, any other
  // reason), `pendingProfileUrls` is empty and the reconciliation loop below
  // would mark every previously-pending target as ACCEPTED. That produced
  // false acceptances, false acceptance-digest notifications, and
  // permanently-stamped wrong status in the campaign CSV. Stop here when
  // the scrape did not complete successfully.
  //
  // The early-return path is wrapped in `withFileLock` so the read +
  // mutate + write of `lastPollAt` is atomic against any concurrent
  // successful poll or digest send.
  if (!scrapeOk) {
    await withFileLock(STATE_FILE, async () => {
      const stateOnly = await readAcceptanceState();
      stateOnly.lastPollAt = new Date().toISOString();
      await fs.mkdir(STATE_DIR, { recursive: true });
      await atomicWriteJson(STATE_FILE, stateOnly);
    });
    try {
      const { appendEvent } = await import("@/server/audit");
      appendEvent({
        ts: Date.now(),
        kind: "li.acceptance_poll",
        what: `LinkedIn acceptance poll · scrape failed (${scrapeNote})`,
        actor: "cron",
        meta: {
          ok: false,
          pendingScraped: 0,
          newlyAccepted: 0,
          note: scrapeNote,
          watched: watch.size,
        },
      });
    } catch {
      /* audit must not break poll */
    }
    return {
      ok: false,
      pendingScraped: 0,
      newlyAccepted: 0,
      newlyWithdrawn: 0,
      note: scrapeNote || "scrape failed",
      startedAt,
      endedAt: new Date().toISOString(),
    };
  }

  // Hold the file lock across the entire read-mutate-write so a concurrent
  // `sendAcceptanceDigest()` cannot clobber the digest items we're about
  // to push. The `if (!scrapeOk)` guard above already returned early —
  // if we got here, the scrape succeeded and reconciliation is safe.
  type ReconcileResult = {
    newlyAccepted: number;
    pendingStamps: Array<{ slug: string; url: string; patch: Record<string, string> }>;
  };
  const result: ReconcileResult = await withFileLock(STATE_FILE, async (): Promise<ReconcileResult> => {
    const state = await readAcceptanceState();
    const now = new Date().toISOString();
    let newlyAccepted = 0;
    // BUG-A-40 (medium): the previous loop awaited stampRow (which acquires
    // the per-campaign CSV lock) INSIDE the STATE_FILE lock. UI poll +
    // setWithdrawn could stall for the full N×M (campaigns × targets)
    // serial-IO duration. Collect the patches here and apply them OUTSIDE
    // the STATE_FILE lock below — stampRow doesn't depend on STATE_FILE
    // contents so no consistency is lost.
    const pendingStamps: Array<{ slug: string; url: string; patch: Record<string, string> }> = [];

    for (const [url, infos] of watch.entries()) {
      const previous = state.perTarget[url];
      const isPendingNow = pendingProfileUrls.has(url);
      const primary = infos[0]!;

      if (isPendingNow) {
        state.perTarget[url] = {
          slug: primary.slug,
          name: primary.name,
          profileUrl: url,
          lastStatus: "pending",
          firstSeenPendingAt: previous?.firstSeenPendingAt ?? now,
          lastSeenAt: now,
        };
        for (const info of infos) {
          pendingStamps.push({ slug: info.slug, url, patch: { status_invite: "pending" } });
        }
        continue;
      }

      if (previous?.lastStatus === "pending") {
        // [BUG_AUDIT #032] On a partial scrape (cap reached without
        // end-of-list proof), the absence of the URL from
        // `pendingProfileUrls` does NOT prove the invite was accepted —
        // it only proves the URL wasn't in the first ~12 scroll pages.
        // Refuse to flip pending → accepted in that case; leave the row
        // as pending and bump lastSeenAt so operators see we're still
        // tracking it.
        if (partialScrape) {
          state.perTarget[url] = {
            ...previous,
            lastSeenAt: now,
          };
          continue;
        }
        newlyAccepted += 1;
        state.perTarget[url] = {
          ...previous,
          lastStatus: "accepted",
          acceptedAt: now,
          lastSeenAt: now,
        };
        state.pendingDigest.push({
          slug: primary.slug,
          name: primary.name,
          profileUrl: url,
          acceptedAt: now,
        });
        for (const info of infos) {
          pendingStamps.push({
            slug: info.slug,
            url,
            patch: { status_invite: "accepted", accepted_at: now },
          });
        }
        continue;
      }

      if (!previous) {
        state.perTarget[url] = {
          slug: primary.slug,
          name: primary.name,
          profileUrl: url,
          lastStatus: "unknown",
          lastSeenAt: now,
        };
      } else if (previous.lastStatus === "accepted") {
        state.perTarget[url] = { ...previous, lastSeenAt: now };
      } else if (previous.lastStatus === "unknown") {
        // BUG-A-17 (low): the previous code never re-evaluated rows
        // stamped "unknown" — they were stuck forever even after a
        // subsequent poll might have detected them. If the URL is now
        // pending in the scrape, flip to "pending" with a fresh
        // firstSeenPendingAt; otherwise just bump lastSeenAt so the
        // operator can see we're still aware of the row.
        state.perTarget[url] = { ...previous, lastSeenAt: now };
      }
    }

    state.lastPollAt = now;
    // Inside the file lock — write directly with the lock-free helper so we
    // don't deadlock on the same lock.
    await fs.mkdir(STATE_DIR, { recursive: true });
    await atomicWriteJson(STATE_FILE, state);

    return { newlyAccepted, pendingStamps };
  });

  // BUG-A-40: apply CSV stamps OUTSIDE the STATE_FILE lock — each stampRow
  // takes the per-campaign CSV lock independently and doesn't depend on
  // STATE_FILE contents, so deferring them out cuts the STATE_FILE
  // hold-time from O(targets) IO to O(1) IO. UI poll + setWithdrawn don't
  // stall behind the campaign CSV writes anymore.
  for (const stamp of result.pendingStamps) {
    await stampRow(stamp.slug, stamp.url, stamp.patch);
  }

  try {
    const { appendEvent } = await import("@/server/audit");
    appendEvent({
      ts: Date.now(),
      kind: "li.acceptance_poll",
      what: `LinkedIn acceptance poll · pending=${pendingProfileUrls.size} accepted=${result.newlyAccepted}`,
      actor: "cron",
      meta: {
        ok: scrapeOk,
        pendingScraped: pendingProfileUrls.size,
        newlyAccepted: result.newlyAccepted,
        note: scrapeNote,
      },
    });
  } catch {
    /* audit must not break poll */
  }

  return {
    ok: scrapeOk,
    pendingScraped: pendingProfileUrls.size,
    newlyAccepted: result.newlyAccepted,
    newlyWithdrawn: 0,
    note: scrapeNote,
    startedAt,
    endedAt: new Date().toISOString(),
  };
}

async function scrapeSentInvites(page: Page): Promise<Set<string>> {
  const urls = await page.evaluate(() => {
    const out = new Set<string>();
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href*='/in/']"));
    for (const a of links) {
      const href = a.href.split("?")[0];
      // BUG-A-21 (low): require the canonical /in/<vanity>/ shape and
      // exclude profile-overlay variants like /in/<vanity>/overlay/photo
      // which the broader `/in/` regex was including. The overlay rows
      // never collide with watch-map keys (they had path suffixes), but
      // they inflated the audit log's pendingScraped count and made
      // throttle diagnostics misleading.
      if (/^https?:\/\/[^/]+\/in\/[^/?#]+\/?$/i.test(href)) {
        out.add(href);
      }
    }
    return Array.from(out);
  });
  // BUG-A-13: route every scraped href through canonicalizeProfileUrl so
  // the Set we hand back uses the same shape as the watch map keys.
  return new Set(Array.from(urls).map(canonicalizeProfileUrl));
}

async function scrollSentInvitesList(page: Page): Promise<boolean> {
  return await page.evaluate(() => {
    const scrollBy = (el: HTMLElement, delta: number): boolean => {
      const before = el.scrollTop;
      el.scrollBy(0, delta);
      return el.scrollTop !== before;
    };
    const main = document.querySelector("main") as HTMLElement | null;
    if (main && main.scrollHeight > main.clientHeight + 20) {
      return scrollBy(main, Math.max(600, Math.floor(main.clientHeight * 0.85)));
    }
    const root = document.scrollingElement as HTMLElement | null;
    if (root && root.scrollHeight > root.clientHeight + 20) {
      return scrollBy(root, Math.max(600, Math.floor(root.clientHeight * 0.85)));
    }
    return false;
  });
}

/**
 * Send the daily acceptance digest. Drains pendingDigest even if empty.
 */
export async function sendAcceptanceDigest(): Promise<{
  delivered: boolean;
  count: number;
  note: string;
}> {
  // BUG-A-2 (high): the original implementation held STATE_FILE for the entire
  // notify() call, blocking pollAcceptance + setWithdrawn for the duration of
  // the Telegram HTTPS POST (no timeout). Split into three phases:
  //   1) snapshot items + build digest text under lock
  //   2) send via notify() OUTSIDE the lock
  //   3) re-acquire lock to drain only the items we sent (preserving any new
  //      arrivals enqueued by concurrent polls during phase 2)
  let count = 0;
  let result: { ok: boolean; error?: string } = { ok: false, error: "no items" };

  type Snapshot = { items: AcceptanceState["pendingDigest"]; body: string };
  // Phase 1: snapshot under lock. Returning the snapshot from the
  // withFileLock callback avoids the TS narrowing pitfall around closure
  // assignment to an outer `let`.
  const snapshot: Snapshot | null = await withFileLock(STATE_FILE, async (): Promise<Snapshot | null> => {
    const state = await readAcceptanceState();
    const items = state.pendingDigest.slice();
    count = items.length;
    if (count === 0) {
      state.lastDigestAt = new Date().toISOString();
      await fs.mkdir(STATE_DIR, { recursive: true });
      await atomicWriteJson(STATE_FILE, state);
      result = { ok: false, error: "nothing to digest" };
      return null;
    }

    const bySlug: Record<string, typeof items> = {};
    for (const it of items) {
      bySlug[it.slug] = bySlug[it.slug] ?? [];
      bySlug[it.slug].push(it);
    }
    const lines: string[] = [`${count} new connection(s) accepted:`];
    for (const slug of Object.keys(bySlug).sort()) {
      lines.push("");
      lines.push(`• ${slug} — ${bySlug[slug].length} accepted`);
      for (const item of bySlug[slug].slice(0, 10)) {
        lines.push(`  – ${item.name}`);
      }
      if (bySlug[slug].length > 10) lines.push(`  …and ${bySlug[slug].length - 10} more`);
    }
    return { items, body: lines.join("\n") };
  });

  if (snapshot) {
    // PHASE 2: network call outside the lock so a slow / hung Telegram
    // socket no longer freezes pollAcceptance / setWithdrawn / withdraw API.
    const sendRes = await notify({
      kind: "campaign_acceptance",
      title: `LinkedIn — ${count} acceptance${count === 1 ? "" : "s"}`,
      body: snapshot.body,
      urgent: true,
    });
    result = { ok: sendRes.ok, error: sendRes.error };

    if (sendRes.ok) {
      // PHASE 3: drain only the items we sent; concurrent pollAcceptance may
      // have appended more items to pendingDigest while phase 2 was in flight —
      // those must be preserved for the next digest cycle.
      const sentIds = new Set(
        snapshot.items.map((it) => `${it.profileUrl}|${it.acceptedAt}`),
      );
      await withFileLock(STATE_FILE, async () => {
        const fresh = await readAcceptanceState();
        fresh.pendingDigest = fresh.pendingDigest.filter(
          (it) => !sentIds.has(`${it.profileUrl}|${it.acceptedAt}`),
        );
        fresh.lastDigestAt = new Date().toISOString();
        await fs.mkdir(STATE_DIR, { recursive: true });
        await atomicWriteJson(STATE_FILE, fresh);
      });
    }
  }
  try {
    const { appendEvent } = await import("@/server/audit");
    appendEvent({
      ts: Date.now(),
      kind: "li.digest_sent",
      what: `LinkedIn acceptance digest · count=${count} delivered=${result.ok}`,
      actor: "cron",
      meta: { count, delivered: result.ok, error: result.error },
    });
  } catch {
    /* audit must not break digest */
  }
  return { delivered: result.ok, count, note: result.error ?? "" };
}

export async function recordPendingInvite(args: ApplyPendingInviteArgs): Promise<{
  ok: boolean;
  changed: boolean;
}> {
  const profileUrl = canonicalizeProfileUrl(args.profileUrl);
  const nextArgs = { ...args, profileUrl };
  let changed = false;
  await withFileLock(STATE_FILE, async () => {
    const current = await readAcceptanceState();
    const result = applyPendingInvite(current, nextArgs);
    changed = result.changed;
    if (!changed) return;
    await fs.mkdir(STATE_DIR, { recursive: true });
    await atomicWriteJson(STATE_FILE, result.state);
  });
  if (changed) {
    await stampRow(args.slug, profileUrl, { status_invite: "pending" });
  }
  return { ok: true, changed };
}

/* ────────────────────────── withdraw setter ────────────────────────── */

export interface ApplyWithdrawnArgs {
  profileUrl: string;
  reason?: string;
  now: string;
}

/**
 * Pure transformation: apply a withdraw to the perTarget map. Returns the new
 * state plus a `changed` flag (false when the target is unknown or already
 * withdrawn) so callers can skip disk IO when there's nothing to persist.
 */
export function applyWithdrawn(
  state: AcceptanceState,
  args: ApplyWithdrawnArgs,
): { state: AcceptanceState; changed: boolean } {
  const previous = state.perTarget[args.profileUrl];
  if (!previous) return { state, changed: false };
  if (previous.lastStatus === "withdrawn") return { state, changed: false };
  return {
    state: {
      ...state,
      perTarget: {
        ...state.perTarget,
        [args.profileUrl]: {
          ...previous,
          lastStatus: "withdrawn",
          withdrawnAt: args.now,
          withdrawnReason: args.reason,
          lastSeenAt: args.now,
        },
      },
    },
    changed: true,
  };
}

/**
 * Mark a target as withdrawn: update perTarget, persist the state file under
 * the existing file lock, and stamp the campaign CSV row so downstream
 * reporting (per-row status) reflects the withdrawal.
 */
export async function setWithdrawn(
  slug: string,
  profileUrl: string,
  reason?: string,
): Promise<{ ok: boolean; changed: boolean }> {
  const now = new Date().toISOString();
  let changed = false;
  // BUG-A-4 (high): acceptance state keys are canonicalized
  // (canonicalizeProfileUrl strips trailing slashes, locale subdomains,
  // query strings, etc.) but the withdraw route accepts the raw URL
  // straight from the operator/UI — `state.perTarget[profileUrl]` would
  // miss every non-canonical input, leaving the row stuck in "pending"
  // even after a successful Playwright withdraw. Canonicalize once,
  // here, and use the canonical form for both state lookup AND CSV
  // stamping. (stampRow also canonicalizes both sides for BUG-A-3, so
  // CSV rows with arbitrary profile_url shapes still match.)
  const canonUrl = canonicalizeProfileUrl(profileUrl);
  // Capture whether we need to stamp the CSV. Skip the stamp when the
  // target was ALREADY in `withdrawn` state pre-call — the CSV is
  // already consistent and re-stamping just burns the per-campaign
  // CSV lock for no gain (BUG-A-12).
  let shouldStamp = true;
  await withFileLock(STATE_FILE, async () => {
    const current = await readAcceptanceState();
    const previous = current.perTarget[canonUrl];
    if (previous && previous.lastStatus === "withdrawn") {
      // Already withdrawn AND was already in state — CSV stamp is a no-op
      // BUG-A-12 (low): skip the wasted readTargets/writeTargets cycle.
      shouldStamp = false;
    }
    const result = applyWithdrawn(current, { profileUrl: canonUrl, reason, now });
    if (!result.changed) return;
    changed = true;
    await fs.mkdir(STATE_DIR, { recursive: true });
    await atomicWriteJson(STATE_FILE, result.state);
  });
  if (shouldStamp) {
    // CSV stamp runs when the perTarget entry was NOT already withdrawn.
    // The mutateTargets helper is a no-op when the row matches nothing
    // or the patch is identical, so this stays safe + keeps CSV in sync
    // if the state file was written by an older code path that didn't
    // set the column.
    await stampRow(slug, canonUrl, {
      status_invite: "withdrawn",
      withdrawn_at: now,
      ...(reason ? { withdrawn_reason: reason } : {}),
    });
  }
  return { ok: true, changed };
}

async function stampRow(
  slug: string,
  profileUrl: string,
  patch: Record<string, string>,
): Promise<void> {
  // BUG-A-3 (high): the watch map keys (and the `profileUrl` parameter
  // here) are canonicalized via `canonicalizeProfileUrl`, but
  // `r.profile_url.trim()` is the raw CSV string — trailing slashes,
  // query strings, locale subdomains, and encoded vanity variants never
  // matched, so the in-memory acceptance state would diverge from the
  // CSV permanently. Canonicalize BOTH sides of the comparison so the
  // CSV row is found regardless of how the operator originally wrote
  // the URL.
  const targetCanon = canonicalizeProfileUrl(profileUrl);
  await mutateTargets(slug, (current) => {
    const headers = [...current.headers];
    for (const k of Object.keys(patch)) if (!headers.includes(k)) headers.push(k);
    let touched = false;
    const rows = current.rows.map((r) => {
      const rowCanon = canonicalizeProfileUrl(r.profile_url.trim());
      if (rowCanon !== targetCanon) return r;
      touched = true;
      return { ...r, extra: { ...r.extra, ...patch } };
    });
    if (!touched) return null;
    return { headers, rows };
  });
}
