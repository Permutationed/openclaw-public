import type { LeadsDb } from "./db";
import type { InboxMessage, LeadRow, LeadCategory } from "./types";
import type { ClassifierHints, ClassifierResult } from "./classifier";
import type { HunterEnrichment } from "./hunter";
import type { ProbeResult } from "./health-probe";
import { extractDomain } from "./mute";

export const HIGH_CONFIDENCE_THRESHOLD = 0.8;
const INVALID_WATERMARK_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const REAL_LEAD_CATEGORIES: ReadonlySet<LeadCategory> = new Set([
  "investor", "biotech", "yc-peer", "customer-reply", "recruiter", "school", "other-real",
]);

export interface SweepResult {
  ok: boolean;
  error?: string;
  newLeads: number;
  muted: number;
  classified: number;
  notified: number;
  durationMs: number;
}

export interface SweepDeps {
  probe: () => Promise<ProbeResult>;
  readInbox: (sinceIso: string | null) => Promise<InboxMessage[]>;
  /** BUG-A2-1: when set, the sweep treats `messages.length >= readInboxLimit`
   * as "may have more pages" and refuses to advance the watermark. */
  readInboxLimit?: number;
  classify: (
    db: LeadsDb,
    msg: InboxMessage,
    hints?: ClassifierHints,
  ) => Promise<ClassifierResult>;
  enrich: (db: LeadsDb, domain: string) => Promise<HunterEnrichment | null>;
  notifyHighConfidence: (lead: LeadRow) => Promise<void>;
  /**
   * Optional pre-classification roster lookup. When the sender appears in
   * an outbound campaign roster, the resolved slug is forwarded to the
   * classifier as a hint so it favors `customer-reply` and references the
   * campaign in the rationale. Failures here are non-fatal: the sweep
   * continues without the hint.
   */
  matchOutboundRoster?: (fromEmail: string) => Promise<{ slug: string } | null>;
  sendEmail?: never; // sentinel — sweep MUST NOT send
}

export async function runSweep(db: LeadsDb, deps: SweepDeps): Promise<SweepResult> {
  const start = Date.now();
  const probe = await deps.probe();
  if (!probe.ok) {
    return {
      ok: false,
      error: `outlook probe: ${probe.reason ?? "unknown"}`,
      newLeads: 0, muted: 0, classified: 0, notified: 0,
      durationMs: Date.now() - start,
    };
  }

  // use the OLDEST per-inbox watermark when
  // present so the reader fetches messages newer than the laggiest
  // account's cursor. This prevents a fast-moving primary inbox from
  // racing past a slow secondary's unread mail. Falls back to the
  // global watermark for installs that haven't recorded per-inbox yet.
  const rawPerInbox = db.allInboxWatermarks();
  const allPerInbox = rawPerInbox.filter(isValidWatermark);
  const oldestPerInbox = allPerInbox.length > 0
    ? allPerInbox.reduce((min, w) => (w < min ? w : min))
    : null;
  const rawGlobalWatermark = db.getInboxWatermark();
  const globalWatermark = isValidWatermark(rawGlobalWatermark) ? rawGlobalWatermark : null;
  // Use the older of (oldest per-inbox, global) so we never skip mail.
  let watermark =
    oldestPerInbox && globalWatermark
      ? oldestPerInbox < globalWatermark
        ? oldestPerInbox
        : globalWatermark
      : oldestPerInbox ?? globalWatermark;
  const hadInvalidWatermark =
    (rawGlobalWatermark !== null && !isValidWatermark(rawGlobalWatermark)) ||
    rawPerInbox.some((w) => !isValidWatermark(w));
  if (!watermark && hadInvalidWatermark) {
    watermark = new Date(Date.now() - INVALID_WATERMARK_LOOKBACK_MS).toISOString();
  }
  // previously an osascript timeout, malformed JSON, or any
  // parser throw rejected the whole sweep with a 500. Catch the
  // readInbox failure and surface it as a structured `ok:false` result
  // (also: do NOT advance the watermark).
  let messages: Awaited<ReturnType<typeof deps.readInbox>>;
  try {
    messages = await deps.readInbox(watermark);
  } catch (err) {
    return {
      ok: false,
      error: `inbox read failed: ${(err as Error).message}`,
      newLeads: 0, muted: 0, classified: 0, notified: 0,
      durationMs: Date.now() - start,
    };
  }

  let muted = 0;
  let classified = 0;
  let notified = 0;
  let newLeads = 0;
  let highest = watermark;
  // track the highest receivedAt per target_inbox so each
  // account's cursor advances independently. A newer message in account A
  // no longer skips past older unread messages in account B.
  const highestByInbox = new Map<string, string>();
  // B-1: oldest receivedAt of a transient (cap-hit / bedrock error /
  // parse error) row, both globally and per-inbox. The watermark advance
  // at end-of-sweep is clamped just below this so the next sweep
  // re-encounters the unclassified message.
  let earliestTransient: string | null = null;
  const earliestTransientByInbox = new Map<string, string>();
  const latestByThread = latestInboundByThread(messages);

  for (const m of messages) {
    if (highest === null || m.receivedAt > highest) highest = m.receivedAt;
    const inboxKey = m.targetInbox ?? "";
    const prev = highestByInbox.get(inboxKey);
    if (!prev || m.receivedAt > prev) highestByInbox.set(inboxKey, m.receivedAt);

    const threadKey = messageThreadKey(m);
    if (threadKey && latestByThread.get(threadKey) !== m.receivedAt) {
      continue;
    }
    if (m.hasLaterOutbound) {
      continue;
    }

    const fromDomain = extractDomain(m.fromEmail);
    if (db.matchesMute({ fromEmail: m.fromEmail, fromDomain })) {
      muted++;
      continue;
    }
    // dedupe key includes target_inbox so the same Outlook
    // message ID across two configured accounts isn't conflated. The
    // schema's UNIQUE on outlook_message_id remains as a coarse safety
    // net; the per-inbox check is the authoritative one.
    const leadId = makeLeadId(m.targetInbox ?? "", m.outlookMessageId);
    if (db.getLeadById(leadId) || db.hasLeadInInbox(m.outlookMessageId, m.targetInbox ?? "")) {
      continue;
    }

    // Pre-classification roster lookup (best-effort). When the sender is
    // on a campaign roster, forward the slug as a classifier hint —
    // strengthens customer-reply detection and surfaces the campaign in
    // the rationale. A roster-lookup failure is logged + dropped; we
    // never fail a sweep over it.
    let hints: ClassifierHints | undefined;
    if (deps.matchOutboundRoster) {
      try {
        const match = await deps.matchOutboundRoster(m.fromEmail);
        if (match) hints = { outboundCampaignSlug: match.slug };
      } catch (err) {
        console.warn(
          "[sweep] roster lookup failed:",
          (err as Error).message,
        );
      }
    }

    let result: ClassifierResult;
    try {
      result = await deps.classify(db, m, hints);
      classified++;
    } catch (err) {
      // B-2: Quarantine unclassified mail under "system" so a thrown
      // classifier (network/bedrock import failure, ledger SQLite error)
      // doesn't pollute the pending-leads queue with confidence-0 rows.
      // Marked transient so the watermark is held behind this message
      // and the next sweep retries classification.
      result = {
        category: "system",
        confidence: 0,
        rationale: `classifier error: ${(err as Error).message}`.slice(0, 280),
        draftReply: null,
        transient: true,
      };
    }

    if (result.transient) {
      // B-1: record the earliest unclassified row so the post-loop
      // watermark advance does NOT skip past it. We still continue past
      // it within this sweep — there's nothing actionable to insert.
      if (!earliestTransient || m.receivedAt < earliestTransient) {
        earliestTransient = m.receivedAt;
      }
      const prevT = earliestTransientByInbox.get(inboxKey);
      if (!prevT || m.receivedAt < prevT) {
        earliestTransientByInbox.set(inboxKey, m.receivedAt);
      }
    }

    if (!REAL_LEAD_CATEGORIES.has(result.category)) {
      continue;
    }

    let enrichmentJson: string | null = null;
    try {
      const enr = await deps.enrich(db, fromDomain);
      if (enr) enrichmentJson = JSON.stringify(enr);
    } catch {
      // enrichment failure is non-fatal — proceed without it
    }

    const lead: LeadRow = {
      id: leadId,
      outlookMessageId: m.outlookMessageId,
      outlookThreadId: m.outlookThreadId,
      receivedAt: m.receivedAt,
      fromName: m.fromName,
      fromEmail: m.fromEmail,
      fromDomain,
      toEmails: m.toEmails,
      subject: m.subject,
      bodyText: m.bodyText,
      category: result.category,
      confidence: result.confidence,
      rationale: result.rationale,
      draftReply: result.draftReply,
      enrichmentJson,
      action: "pending",
      actedAt: null,
      sentMessageId: null,
      targetInbox: m.targetInbox ?? "",
      createdAt: new Date().toISOString(),
    };
    // only count + notify when the insert actually wrote a new
    // row. INSERT OR IGNORE silently drops duplicates from a concurrent
    // sweep, so the prior "newLeads++/notify" path double-counted and
    // double-fired Telegram notifications for the same Outlook message.
    const wasInserted = db.insertLead(lead);
    if (!wasInserted) continue;
    newLeads++;

    if (result.confidence >= HIGH_CONFIDENCE_THRESHOLD) {
      try {
        await deps.notifyHighConfidence(lead);
        notified++;
      } catch {
        // notification failure is non-fatal
      }
    }
  }

  // only advance the watermark when we know we read EVERY
  // message newer than the prior watermark. The reader caps at
  // DEFAULT_LIMIT — if it hit the cap, there may be older unread
  // messages we haven't seen, so leave the watermark where it is and
  // let the next sweep re-page from the same boundary.
  // setInboxWatermark already prevents non-monotonic moves
  // (see db.ts), so we can safely advance to `highest` strictly greater
  // than `watermark` without resurrecting old mail.
  // B-1: when any message in this sweep was transiently unclassified
  // (cap hit / Bedrock outage / parse error), clamp the global advance
  // to just below the earliest transient row. Same per-inbox: a
  // transient row for inbox A holds A's cursor without affecting B.
  //
  // BUG_AUDIT #104 (P2): the AppleScript reader caps PER ACCOUNT at
  // `takeCount = limit`, so a 3-account install with limit=30 can
  // legitimately return 90 messages without any single inbox having
  // been truncated. Pre-fix, `messages.length >= limit` was the
  // truncation signal — when ANY inbox hit its cap (or even when the
  // total just exceeded the global limit), every per-inbox watermark
  // was held back. Compute per-inbox cap-hit metadata so each inbox's
  // cursor advances independently, and only freeze the global cursor
  // when at least one inbox actually saturated.
  const limit = deps.readInboxLimit ?? 30;
  const messagesByInbox = new Map<string, number>();
  for (const m of messages) {
    const k = m.targetInbox ?? "";
    messagesByInbox.set(k, (messagesByInbox.get(k) ?? 0) + 1);
  }
  // Per-inbox cap-hit: this inbox returned exactly the cap (or more),
  // implying the reader stopped at the limit and there may be older
  // mail not yet seen.
  const inboxCapHit = (inbox: string): boolean =>
    (messagesByInbox.get(inbox) ?? 0) >= limit;
  const anyInboxCapHit = [...messagesByInbox.keys()].some(inboxCapHit);
  const advanceTo = clampToTransient(highest, earliestTransient, watermark);
  if (advanceTo && advanceTo !== watermark && !anyInboxCapHit) {
    db.setInboxWatermark(advanceTo);
  }
  // BUG_AUDIT #104: persist per-inbox watermarks for inboxes that did
  // NOT hit their cap. A capped inbox holds its own cursor, but other
  // inboxes' cursors still advance. Same transient clamp per inbox.
  for (const [inbox, hi] of highestByInbox.entries()) {
    if (inboxCapHit(inbox)) continue;
    const transient = earliestTransientByInbox.get(inbox) ?? null;
    const safe = clampToTransient(hi, transient, null);
    if (safe) db.setInboxWatermarkFor(inbox, safe);
  }

  return { ok: true, newLeads, muted, classified, notified, durationMs: Date.now() - start };
}

function makeLeadId(targetInbox: string, outlookMessageId: string): string {
  // Stable, filesystem-safe id. Empty target_inbox preserved for
  // backwards compatibility with single-account installs (existing rows
  // were `lead_<msgId>` with empty target_inbox).
  return targetInbox
    ? `lead_${encodeURIComponent(targetInbox)}_${outlookMessageId}`
    : `lead_${outlookMessageId}`;
}

function latestInboundByThread(messages: InboxMessage[]): Map<string, string> {
  const latest = new Map<string, string>();
  for (const m of messages) {
    const key = messageThreadKey(m);
    if (!key) continue;
    const prev = latest.get(key);
    if (!prev || m.receivedAt > prev) latest.set(key, m.receivedAt);
  }
  return latest;
}

function messageThreadKey(m: InboxMessage): string | null {
  const inbox = (m.targetInbox ?? "").toLowerCase();
  if (m.outlookThreadId) return `${inbox}:thread:${m.outlookThreadId}`;
  const sender = m.fromEmail.trim().toLowerCase();
  const subject = normalizeThreadSubject(m.subject);
  if (!sender || !subject) return null;
  return `${inbox}:fallback:${sender}:${subject}`;
}

function normalizeThreadSubject(subject: string): string {
  return subject
    .replace(/^\s*(?:re|fw|fwd)\s*:\s*/gi, "")
    .trim()
    .toLowerCase();
}

function isValidWatermark(value: string | null): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  return year >= 2000 && year <= 2100 && Number.isFinite(Date.parse(value));
}

/**
 * B-1: clamp a candidate watermark advance so it never moves past the
 * earliest transient (un-classified) message in the same sweep. If the
 * earliest transient is at or before the prior watermark, just keep the
 * prior watermark — never roll backwards. Returns null when there is
 * nothing safe to advance to.
 */
function clampToTransient(
  candidate: string | null,
  transient: string | null,
  priorWatermark: string | null,
): string | null {
  if (!candidate) return null;
  if (!transient) return candidate;
  // Use string compare on ISO-8601 timestamps — the existing watermark
  // logic relies on the same lexicographic ordering.
  if (candidate < transient) return candidate;
  // Fall back to (transient - 1ms) so the next sweep re-fetches the
  // transient row but doesn't re-fetch already-classified rows above it.
  const ts = Date.parse(transient);
  if (!Number.isFinite(ts)) return priorWatermark;
  const safe = new Date(ts - 1).toISOString();
  if (priorWatermark && safe < priorWatermark) return priorWatermark;
  return safe;
}
