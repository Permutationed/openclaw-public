/**
 * Reply matcher — background sweep.
 *
 * Periodically reads the Outlook inbox via `readInbox()` (existing leads
 * sweep entry-point) and, for each fresh message, asks
 * `matchReplyToCampaign()` to attribute it to an active email campaign.
 * On match, that helper appends a row to the campaign's `replies.jsonl`,
 * which `getCampaign` / `getReplyStats` pick up immediately.
 *
 * State persistence: we keep `lastSweepIso` in a small JSON file under
 * `~/.openclaw/dashboard/email/reply-matcher-state.json`. Each successful
 * run advances `lastSweepIso = now`. If the file is missing or unreadable
 * we default to `now - 30 minutes` so a freshly-deployed dashboard still
 * catches recent replies on its first run.
 *
 * Robustness: if `readInbox()` throws (Outlook not running, AppleScript
 * timeout, etc.) we return zero counts and DO NOT propagate. The cron
 * should not crash because Outlook briefly went away — the next tick
 * picks up where this one left off because we don't advance state on
 * failure.
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { atomicWriteJson } from "@/lib/file-lock";
import { readInbox as realReadInbox } from "@/lib/leads/inbox-reader";
import {
  matchReplyToCampaign as realMatchReplyToCampaign,
  type IncomingReply,
  type MatchResult,
} from "@/lib/email/campaigns";
import type { InboxMessage } from "@/lib/leads/types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ReplyMatcherDeps {
  /** Inject the inbox reader. Defaults to the real Outlook AppleScript reader. */
  readInbox?: (opts: {
    sinceIso?: string;
    limit?: number;
    timeoutMs?: number;
  }) => Promise<InboxMessage[]>;
  /** Inject the per-message matcher. Defaults to the real campaigns helper. */
  matchReplyToCampaign?: (
    reply: IncomingReply,
  ) => Promise<MatchResult | null>;
  now?: () => Date;
  /** Path to JSON state file holding `lastSweepIso`. */
  statePath?: string;
}

export interface ReplyMatcherResult {
  /** Number of inbox messages inspected this run. */
  scanned: number;
  /** Number of inspections that produced a campaign match. */
  matched: number;
  /** Unique campaign slugs that received at least one match this run. */
  campaignsTouched: string[];
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULT_LOOKBACK_MS = 30 * 60_000;
const READ_INBOX_LIMIT = 200;
const READ_INBOX_TIMEOUT_MS = 60_000;

function defaultStatePath(): string {
  return join(
    env.HOME,
    ".openclaw",
    "dashboard",
    "email",
    "reply-matcher-state.json",
  );
}

interface PersistedState {
  lastSweepIso?: string;
}

/**
 * BUG_AUDIT #107 (P2): validate the persisted timestamp before
 * returning it. A corrupt `lastSweepIso` (manual edit, partial write,
 * truncated file) used to flow straight to AppleScript via the inbox
 * reader's pivot string and abort the sweep on every tick, with the
 * matcher never repairing the file. Reject anything that isn't a
 * parseable ISO-8601 string and treat it as "no state" so the
 * caller falls back to the default 30-minute lookback.
 */
function isValidSweepIso(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value)) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  // Sanity-bound the year so a "0001-01-01T..." string can't be used
  // to force a several-million-message sweep on the next tick.
  const year = Number(value.slice(0, 4));
  return year >= 2000 && year <= 2100;
}

async function readState(path: string): Promise<PersistedState | null> {
  try {
    const text = await fs.readFile(path, "utf8");
    const obj = JSON.parse(text) as PersistedState;
    if (!obj || typeof obj !== "object") return null;
    if (obj.lastSweepIso != null && !isValidSweepIso(obj.lastSweepIso)) {
      console.warn(
        `[reply-matcher] discarding invalid lastSweepIso ${JSON.stringify(obj.lastSweepIso)} from ${path}`,
      );
      // Strip the invalid field so the rest of the state (if any) is
      // still usable. The caller's `?? defaultLookback` then kicks in.
      return { ...obj, lastSweepIso: undefined };
    }
    return obj;
  } catch {
    return null;
  }
}

async function writeState(path: string, state: PersistedState): Promise<void> {
  await atomicWriteJson(path, state);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function runReplyMatcher(
  deps?: ReplyMatcherDeps,
): Promise<ReplyMatcherResult> {
  const now = deps?.now ?? (() => new Date());
  const statePath = deps?.statePath ?? defaultStatePath();
  const readInbox = deps?.readInbox ?? realReadInbox;
  const matchReply = deps?.matchReplyToCampaign ?? realMatchReplyToCampaign;

  // 1. Resolve the watermark.
  const persisted = await readState(statePath);
  const sinceIso =
    persisted?.lastSweepIso ??
    new Date(now().getTime() - DEFAULT_LOOKBACK_MS).toISOString();

  // 2. Read the inbox. Outlook flakiness must not crash the cron.
  let messages: InboxMessage[];
  try {
    messages = await readInbox({
      sinceIso,
      limit: READ_INBOX_LIMIT,
      timeoutMs: READ_INBOX_TIMEOUT_MS,
    });
  } catch {
    return { scanned: 0, matched: 0, campaignsTouched: [] };
  }

  // 3. Per-message matching. One bad message must not poison the rest.
  let scanned = 0;
  let matched = 0;
  const touched = new Set<string>();
  // C#5: only advance the watermark when we processed every message in
  //      the window. If we hit the inbox limit we may have replies past
  //      the last message that we did NOT see — keep the watermark at
  //      the highest receivedAt actually inspected so the next sweep
  //      picks them up rather than skipping them forever.
  // C#6: track the earliest receivedAt that failed so we can clamp the
  //      watermark just before it on save and not "advance past" a
  //      reply we never appended.
  let maxProcessedMs: number | null = null;
  let earliestFailedMs: number | null = null;
  let sawUntimedFailure = false;
  for (const msg of messages) {
    scanned += 1;
    let success = false;
    try {
      // TODO: Outlook AppleScript reader does not currently surface custom
      // headers, so `X-Openclaw-Campaign` cannot be read here. Pass
      // `headers: {}` so `matchReplyToCampaign` falls through to the
      // subject+email path. Wiring custom-header parsing is a separate
      // task tracked alongside the inbox reader.
      const result = await matchReply({
        fromEmail: msg.fromEmail,
        subject: msg.subject,
        threadId: msg.outlookThreadId ?? msg.outlookMessageId,
        receivedAt: msg.receivedAt,
        headers: {},
      });
      if (result) {
        matched += 1;
        touched.add(result.slug);
      }
      success = true;
    } catch {
      // Skip the offending message; keep going. Tracked below.
    }
    const ms = Date.parse(msg.receivedAt);
    if (Number.isFinite(ms)) {
      if (success && (maxProcessedMs === null || ms > maxProcessedMs)) {
        maxProcessedMs = ms;
      }
      if (!success && (earliestFailedMs === null || ms < earliestFailedMs)) {
        earliestFailedMs = ms;
      }
    } else if (!success) {
      // C#6 (rescue follow-up): a failed message with an unparseable
      // receivedAt cannot be located on the timeline. Treat that as
      // "do not advance past the previous watermark" so the next
      // sweep replays everything that was in this window. Marker
      // `-Infinity` propagates through the clamp below and pulls the
      // watermark back to `sinceIso - 1ms`.
      sawUntimedFailure = true;
    }
  }

  // 4. Persist the new watermark.
  // - If readInbox returned `READ_INBOX_LIMIT` messages, we likely
  //   truncated; do NOT advance to now() — clamp to maxProcessedMs.
  // - If any message failed mid-sweep, clamp to one millisecond before
  //   the earliest failure so the next sweep retries it.
  // - BUG_AUDIT #027 (P1): otherwise we used to advance to `now()`,
  //   skipping any reply that landed in Outlook AFTER readInbox returned
  //   but BEFORE this writeState call (the inbox AppleScript filters
  //   `time received >= pivot`, so the next sweep's pivot=now would
  //   exclude those replies forever). Cap the advance at the maximum
  //   processed receivedAt PLUS a small overlap, never past it. The
  //   overlap is tiny (1ms) because the inbox reader's `>=` predicate
  //   is inclusive — without the overlap, the next sweep would replay
  //   the highest-receivedAt message we already processed, which is
  //   harmless thanks to appendReply idempotency (C#7).
  let nextWatermarkMs: number;
  if (maxProcessedMs !== null) {
    // Use the highest receivedAt actually inspected as the cap. Add
    // 0ms (just use maxProcessedMs); the inbox reader's pivot uses `>=`
    // so the next sweep picks the same boundary message up again, and
    // appendReply dedupes via threadId+receivedAt.
    nextWatermarkMs = maxProcessedMs;
  } else {
    // No messages processed (empty inbox or all failed without a
    // parseable receivedAt). Stay where we were so the next sweep
    // covers the same window.
    const sinceMs = Date.parse(sinceIso);
    nextWatermarkMs = Number.isFinite(sinceMs) ? sinceMs : now().getTime();
  }
  const hitLimit = messages.length >= READ_INBOX_LIMIT;
  if (hitLimit && maxProcessedMs !== null && maxProcessedMs < nextWatermarkMs) {
    nextWatermarkMs = maxProcessedMs;
  }
  if (earliestFailedMs !== null) {
    const clamp = earliestFailedMs - 1;
    if (clamp < nextWatermarkMs) nextWatermarkMs = clamp;
  }
  // C#6 (rescue follow-up): a failure with an unparseable receivedAt
  // means we don't know where on the timeline to clamp. The safest
  // choice is "don't advance" — pull the watermark back to one ms
  // before our `sinceIso` so the next sweep redoes the entire window.
  // appendReply is idempotent (C#7), so a redo is harmless.
  if (sawUntimedFailure) {
    const sinceMs = Date.parse(sinceIso);
    if (Number.isFinite(sinceMs)) {
      const clamp = sinceMs - 1;
      if (clamp < nextWatermarkMs) nextWatermarkMs = clamp;
    }
  }
  try {
    await writeState(statePath, {
      lastSweepIso: new Date(nextWatermarkMs).toISOString(),
    });
  } catch {
    // State persistence failures are non-fatal; the next run will redo
    // the same window — appendReply is now idempotent (C#7) so the
    // duplicate-reply concern from before is moot.
  }

  return {
    scanned,
    matched,
    campaignsTouched: [...touched],
  };
}
