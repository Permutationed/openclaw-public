import { randomBytes } from "node:crypto";
import { saveDraftViaOutlook } from "@/lib/channels/email";
import { appendEvent } from "@/server/audit";
import {
  checkDraftEligibility,
  type DraftEligibility,
} from "./draft-eligibility";
import type { LeadsDb } from "./db";
import type { LeadRow } from "./types";

export interface PushDraftsResult {
  attempted: number;
  pushed: number;
  failed: number;
  skipped: number;
  errors: Array<{ leadId: string; error: string }>;
  skips: Array<{ leadId: string; reason: string }>;
  durationMs: number;
  targetInbox?: string;
}

export interface PushDraftsDeps {
  /** Override for tests. Default: real `saveDraftViaOutlook`. */
  saveDraft?: typeof saveDraftViaOutlook;
  /** Override for tests. Default: best-effort `appendEvent`. */
  audit?: (ev: Parameters<typeof appendEvent>[0]) => void;
  /** Cap per call so a backed-up queue can't tie up the cron tick for minutes. */
  limit?: number;
  /** Optional account email filter for per-inbox draft pushes. */
  targetInbox?: string;
  /** Override for tests. Default: verifies the Outlook thread is still unanswered. */
  checkEligibility?: (leads: LeadRow[]) => Promise<Map<string, DraftEligibility>>;
}

/** Strip stacked `Re:` / `RE:` prefixes — same shape as /api/leads/act. */
function buildReplySubject(subject: string): string {
  let s = subject.trim();
  while (/^re\s*:\s*/i.test(s)) s = s.replace(/^re\s*:\s*/i, "").trim();
  return `Re: ${s}`;
}

/**
 * Push pending leads with a generated `draftReply` into Outlook's Drafts
 * folder. Idempotent — once a row has `outlook_draft_id` set, it's skipped
 * on subsequent calls. The push is best-effort per row: a single Outlook
 * failure does not abort the batch.
 *
 * Threading caveat: drafts are standalone outgoing messages addressed to
 * the original sender, not `reply()` results. They sit in the correct
 * account's Drafts folder so the user can review, but sending one will
 * start a new thread on the recipient side.
 */
export async function pushPendingDraftsToOutlook(
  db: LeadsDb,
  deps: PushDraftsDeps = {},
): Promise<PushDraftsResult> {
  const start = Date.now();
  const saveDraft = deps.saveDraft ?? saveDraftViaOutlook;
  const checkEligibility = deps.checkEligibility ?? checkDraftEligibility;
  const audit =
    deps.audit ??
    ((ev) => {
      try {
        appendEvent(ev);
      } catch {
        /* audit must not break the push */
      }
    });

  const targetInbox =
    typeof deps.targetInbox === "string" && deps.targetInbox.trim()
      ? deps.targetInbox.trim().toLowerCase()
      : undefined;
  const rawQueue = db.listLeadsAwaitingOutlookDraft({
    limit: deps.limit ?? 25,
    targetInbox,
  });
  const queue = latestQueuedDrafts(rawQueue);
  const result: PushDraftsResult = {
    attempted: 0,
    pushed: 0,
    failed: 0,
    skipped: rawQueue.length - queue.length,
    errors: [],
    skips: rawQueue
      .filter((lead) => !queue.some((candidate) => candidate.id === lead.id))
      .map((lead) => ({ leadId: lead.id, reason: "newer queued reply exists" })),
    durationMs: 0,
    targetInbox,
  };

  let eligibility: Map<string, DraftEligibility>;
  try {
    eligibility = await checkEligibility(queue);
  } catch (err) {
    result.failed += queue.length;
    for (const lead of queue) {
      result.errors.push({
        leadId: lead.id,
        error: `eligibility check failed: ${(err as Error).message}`,
      });
    }
    result.durationMs = Date.now() - start;
    return result;
  }

  for (const lead of queue) {
    const eligible = eligibility.get(lead.id);
    if (!eligible?.ok) {
      result.skipped++;
      result.skips.push({
        leadId: lead.id,
        reason: eligible?.reason || "eligibility missing",
      });
      continue;
    }
    const draftBody = (lead.draftReply ?? "").trim();
    if (!draftBody) continue;
    result.attempted++;
    if (!lead.fromEmail) {
      // Defensive: a malformed lead with no sender can't be replied to.
      result.failed++;
      result.errors.push({ leadId: lead.id, error: "lead has no fromEmail" });
      continue;
    }

    // BUG_AUDIT #024 (P1): atomically claim the row BEFORE calling
    // Outlook. Two pushers (cron tick + manual run, or two cron
    // workers) used to both read the same queue and both create a
    // draft per row. The conditional UPDATE here is the durable claim:
    // only one writer can flip outlook_draft_id from NULL to the
    // sentinel "pending:<token>". Losers fall through and skip.
    const claimToken = randomBytes(8).toString("hex");
    const claimed = db.claimLeadDraftPush(lead.id, claimToken);
    if (!claimed) continue;
    let pushed: { ok: boolean; messageId?: string; error?: string };
    try {
      pushed = await pushSingleDraft(lead, draftBody, saveDraft);
    } catch (err) {
      pushed = { ok: false, error: (err as Error).message };
    }
    if (pushed.ok && pushed.messageId) {
      db.setLeadOutlookDraft(lead.id, pushed.messageId);
      result.pushed++;
      audit({
        ts: Date.now(),
        kind: "lead.draft_pushed",
        what: `Outlook draft created for ${lead.fromEmail}`,
        actor: "cron",
        meta: {
          leadId: lead.id,
          fromEmail: lead.fromEmail,
          category: lead.category,
          targetInbox: lead.targetInbox || null,
          outlookDraftId: pushed.messageId,
        },
      });
    } else {
      // BUG_AUDIT #024: release the claim so the next sweep can retry
      // this row instead of finding it permanently marked
      // "pending:<token>".
      db.releaseLeadDraftClaim(lead.id, claimToken);
      result.failed++;
      result.errors.push({
        leadId: lead.id,
        error: pushed.error ?? "unknown error",
      });
      audit({
        ts: Date.now(),
        kind: "lead.draft_push_failed",
        what: `Outlook draft push failed for ${lead.fromEmail}`,
        actor: "cron",
        meta: {
          leadId: lead.id,
          fromEmail: lead.fromEmail,
          targetInbox: lead.targetInbox || null,
          error: pushed.error ?? "unknown",
        },
      });
    }
  }

  result.durationMs = Date.now() - start;
  return result;
}

function latestQueuedDrafts(queue: LeadRow[]): LeadRow[] {
  const latest = new Map<string, LeadRow>();
  for (const lead of queue) {
    const key = leadThreadKey(lead);
    const prev = latest.get(key);
    if (!prev || lead.receivedAt > prev.receivedAt) latest.set(key, lead);
  }
  return queue.filter((lead) => latest.get(leadThreadKey(lead))?.id === lead.id);
}

function leadThreadKey(lead: LeadRow): string {
  const inbox = (lead.targetInbox ?? "").toLowerCase();
  if (lead.outlookThreadId) return `${inbox}:thread:${lead.outlookThreadId}`;
  const subject = lead.subject
    .replace(/^\s*(?:re|fw|fwd)\s*:\s*/gi, "")
    .trim()
    .toLowerCase();
  return `${inbox}:fallback:${lead.fromEmail.toLowerCase()}:${subject}`;
}

async function pushSingleDraft(
  lead: LeadRow,
  draftBody: string,
  saveDraft: typeof saveDraftViaOutlook,
): Promise<{ ok: boolean; messageId?: string; error?: string }> {
  try {
    const r = await saveDraft({
      to: [lead.fromEmail],
      subject: buildReplySubject(lead.subject || "(no subject)"),
      body: draftBody,
      fromAccount: lead.targetInbox || undefined,
    });
    return r;
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
