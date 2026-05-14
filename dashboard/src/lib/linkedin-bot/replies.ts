import { promises as fs } from "node:fs";
import { join } from "node:path";
import { sweepInbox } from "@/lib/linkedin-bot/inbox";
import { notify } from "@/lib/linkedin-bot/notify";
import { listCampaigns } from "@/lib/campaigns/list";
import { readTargets } from "@/lib/campaigns/targets";
import { withFileLock, atomicWriteJson } from "@/lib/file-lock";
import { env } from "@/lib/env";

const STATE_DIR = join(env.HOME, ".openclaw", "dashboard", "linkedin");
const STATE_FILE = join(STATE_DIR, "replies-state.json");

export interface RepliesState {
  lastSeenByThread: Record<
    string,
    {
      preview: string;
      capturedAt: string;
      sender: string;
      slug?: string;
      alertedAt?: string;
    }
  >;
  lastPollAt?: string;
}

const EMPTY_STATE: RepliesState = { lastSeenByThread: {} };

export async function readRepliesState(): Promise<RepliesState> {
  try {
    const raw = await fs.readFile(STATE_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<RepliesState>;
    return {
      lastSeenByThread: parsed.lastSeenByThread ?? {},
      lastPollAt: parsed.lastPollAt,
    };
  } catch {
    return { ...EMPTY_STATE, lastSeenByThread: {} };
  }
}

export interface PollRepliesResult {
  ok: boolean;
  threadsScraped: number;
  newReplies: number;
  notified: number;
  note: string;
  startedAt: string;
  endedAt: string;
}

/**
 * Sweep the LinkedIn inbox once and fire a Telegram alert for each new
 * inbound DM whose sender we recognize as a campaign target. Idempotent —
 * threads we've already alerted on (matched by preview snippet) are skipped.
 */
export async function pollReplies(): Promise<PollRepliesResult> {
  const startedAt = new Date().toISOString();
  const sweep = await sweepInbox();
  if (!sweep.ok) {
    return {
      ok: false,
      threadsScraped: sweep.threads.length,
      newReplies: 0,
      notified: 0,
      note: sweep.note,
      startedAt,
      endedAt: new Date().toISOString(),
    };
  }

  const senderIndex = await buildSenderIndex();
  const now = new Date().toISOString();
  let newReplies = 0;
  let notified = 0;

  // BUG-A-5 (high): the original poll did `readRepliesState` outside any
  // lock and only used the lock around the final atomicWriteJson. Two
  // concurrent polls (cron + manual UI sweep) read the same baseline,
  // each marked DIFFERENT new replies, then the second writer clobbered
  // the first — losing alerts and double-firing duplicates next tick.
  //
  // Fix splits the work into three phases (mirrors A-2):
  //   1. UNDER LOCK: read state, identify new replies, build a
  //      pendingAlerts list, persist preview/sender/slug pre-stamps so
  //      a parallel poll won't re-process the same threads.
  //   2. OUTSIDE LOCK: send Telegram notifications (network).
  //   3. UNDER LOCK: stamp alertedAt on threads whose notification
  //      succeeded; the second lock acquire preserves any state
  //      additions the next poll wrote in phase 2.
  const pendingAlerts: Array<{
    threadKey: string;
    sender: string;
    href?: string;
    preview: string;
    slug: string;
  }> = [];

  await withFileLock(STATE_FILE, async () => {
    const state = await readRepliesState();
    for (const thread of sweep.threads) {
      if (!thread.preview) continue;
      const previous = state.lastSeenByThread[thread.threadKey];
      const isNew = !previous || previous.preview !== thread.preview;
      // BUG-A-32 (critical): a previous sweep advanced lastSeenByThread under
      // the lock BEFORE notify() was attempted. If notify() then failed, the
      // preview is no longer "new" on the next sweep, but `alertedAt` was
      // never stamped — so the alert is silently dropped. Treat any unread
      // thread whose preview matches the stored entry but lacks `alertedAt`
      // as a retry candidate: queue another notification without
      // double-counting it as a new reply.
      const needsRetry =
        !isNew &&
        thread.unread === true &&
        previous !== undefined &&
        !previous.alertedAt;
      if (!isNew && !needsRetry) continue;
      // Only count + alert when the thread is actually UNREAD. The sweep
      // captures `unread` per thread; without this gate every outbound DM
      // (which also changes the preview) was treated as an inbound reply.
      if (isNew && thread.unread !== true) {
        // BUG-A-46 (low): re-score on every sweep so a thread whose slug
        // was originally undefined (no campaign matched) gets attributed
        // when a NEW campaign with this sender's name is later uploaded.
        // Conversely, if the original match has since been deleted from
        // any campaign, the slug now resolves to undefined and stops
        // contaminating future alerts.
        const reMatched = matchSenderToCampaign(thread.sender, senderIndex);
        state.lastSeenByThread[thread.threadKey] = {
          preview: thread.preview,
          capturedAt: thread.capturedAt,
          sender: thread.sender,
          slug: reMatched ?? previous?.slug,
        };
        continue;
      }
      if (isNew) newReplies += 1;
      const slug =
        matchSenderToCampaign(thread.sender, senderIndex) ?? previous?.slug;
      // Preserve the existing entry shape; on a retry we keep the prior
      // capturedAt/preview (they match the current sweep anyway) and leave
      // alertedAt absent so phase 3 can stamp it on success.
      state.lastSeenByThread[thread.threadKey] = {
        preview: thread.preview,
        capturedAt: thread.capturedAt,
        sender: thread.sender,
        slug,
      };
      if (slug) {
        pendingAlerts.push({
          threadKey: thread.threadKey,
          sender: thread.sender,
          href: thread.href,
          preview: thread.preview,
          slug,
        });
      }
    }
    state.lastPollAt = now;
    await fs.mkdir(STATE_DIR, { recursive: true });
    await atomicWriteJson(STATE_FILE, state);
  });

  // PHASE 2: send notifications outside the lock so a slow Telegram socket
  // doesn't block the next pollReplies tick. BUG-A-32: notify() can throw
  // (network error, secrets unavailable, etc.). Catch per-alert so one
  // failure doesn't abort the whole sweep — and so phase 3 still runs to
  // stamp alertedAt on the alerts that DID succeed. Threads whose notify
  // call failed will have no `alertedAt`, so the next pollReplies sweep
  // will retry them via the needsRetry path in phase 1.
  const successfulAlerts: string[] = [];
  for (const alert of pendingAlerts) {
    try {
      const result = await notify({
        kind: "campaign_reply",
        title: `LinkedIn reply — ${alert.sender}`,
        body: [
          `Campaign: ${alert.slug}`,
          ``,
          alert.preview,
          ``,
          alert.href
            ? `Open: ${alert.href}`
            : "Open: https://www.linkedin.com/messaging/",
        ].join("\n"),
        link: alert.href,
        urgent: true,
        meta: { slug: alert.slug, sender: alert.sender, threadKey: alert.threadKey },
      });
      if (result.ok) {
        notified += 1;
        successfulAlerts.push(alert.threadKey);
      }
    } catch (err) {
      console.warn(
        `[linkedin-bot/replies] notify threw for thread=${alert.threadKey}; will retry next sweep`,
        err,
      );
    }
  }

  // PHASE 3: stamp alertedAt under the lock so a concurrent poll that
  // started during phase 2 sees a consistent state when it lands.
  if (successfulAlerts.length > 0) {
    await withFileLock(STATE_FILE, async () => {
      const fresh = await readRepliesState();
      for (const threadKey of successfulAlerts) {
        const entry = fresh.lastSeenByThread[threadKey];
        if (entry) entry.alertedAt = now;
      }
      await fs.mkdir(STATE_DIR, { recursive: true });
      await atomicWriteJson(STATE_FILE, fresh);
    });
  }

  try {
    const { appendEvent } = await import("@/server/audit");
    appendEvent({
      ts: Date.now(),
      kind: "li.replies_sweep",
      what: `LinkedIn replies sweep · threads=${sweep.threads.length} new=${newReplies} notified=${notified}`,
      actor: "cron",
      meta: {
        threadsScraped: sweep.threads.length,
        newReplies,
        notified,
      },
    });
  } catch {
    /* audit must not break sweep */
  }

  return {
    ok: true,
    threadsScraped: sweep.threads.length,
    newReplies,
    notified,
    note: `${newReplies} new, ${notified} alerted`,
    startedAt,
    endedAt: new Date().toISOString(),
  };
}

interface SenderIndexEntry {
  slug: string;
  tokens: string[];
}

async function buildSenderIndex(): Promise<SenderIndexEntry[]> {
  const out: SenderIndexEntry[] = [];
  const campaigns = await listCampaigns();
  for (const c of campaigns) {
    const targets = await readTargets(c.slug);
    for (const r of targets.rows) {
      const name = r.name.trim();
      if (!name) continue;
      out.push({ slug: c.slug, tokens: tokens(name) });
    }
  }
  return out;
}

// BUG-A-4 (high): raise threshold from 0.6 to 0.85 and refuse to guess when
// multiple campaigns tie within MATCH_TIE_EPS of the best — at 0.6, a single
// shared first-or-last name routes a non-campaign DM to whichever campaign's
// row was iterated first. Misattribution then sticks for the lifetime of the
// thread (see A-46), so favor false negatives (no alert) over silent wrong
// attribution.
const MATCH_THRESHOLD = 0.85;
const MATCH_TIE_EPS = 0.05;

export function matchSenderToCampaign(
  sender: string,
  index: SenderIndexEntry[],
): string | undefined {
  const senderTokens = tokens(sender);
  if (senderTokens.length === 0) return undefined;
  let bestScore = 0;
  const slugsAtBest = new Set<string>();
  for (const entry of index) {
    const score = scoreOverlap(senderTokens, entry.tokens);
    if (score >= MATCH_THRESHOLD) {
      if (score > bestScore + MATCH_TIE_EPS) {
        bestScore = score;
        slugsAtBest.clear();
        slugsAtBest.add(entry.slug);
      } else if (score >= bestScore - MATCH_TIE_EPS) {
        slugsAtBest.add(entry.slug);
        if (score > bestScore) bestScore = score;
      }
    }
  }
  if (slugsAtBest.size === 0) return undefined;
  if (slugsAtBest.size > 1) {
    // Multiple campaigns tied — refuse to guess. Log the ambiguity so
    // operator can resolve manually rather than silently picking one.
    console.warn(
      `[linkedin-bot/replies] ambiguous sender match for "${sender}" — slugs=${[
        ...slugsAtBest,
      ].join(",")} score=${bestScore.toFixed(2)} — skipping attribution`,
    );
    return undefined;
  }
  return [...slugsAtBest][0];
}

function scoreOverlap(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const aSet = new Set(a);
  const bSet = new Set(b);
  let hits = 0;
  for (const t of aSet) if (bSet.has(t)) hits += 1;
  if (hits === 0) return 0;
  const r = hits / aSet.size;
  const p = hits / bSet.size;
  return (2 * r * p) / (r + p);
}

function tokens(s: string): string[] {
  // BUG-A-53 (high): the previous regex `[^a-z0-9\s]` stripped every non-Latin
  // codepoint — CJK, Cyrillic, Arabic, etc. — so a sender like "李雷" or
  // "Иван Петров" produced an empty token list and matchSenderToCampaign
  // never alerted on non-Latin reply senders. Mirror search.ts: use the
  // Unicode property classes \p{L}\p{N} with the /u flag so all real letters
  // and digits survive normalization.
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}
