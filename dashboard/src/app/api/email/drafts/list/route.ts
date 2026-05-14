/**
 * GET /api/email/drafts/list
 *
 * Returns the data the /drafts dashboard needs in one round trip:
 *   - drafted: pending leads with `outlook_draft_id` set (visible in Outlook Drafts)
 *   - awaitingPush: pending leads with draft_reply but no outlook_draft_id (queued for the next sweep)
 *   - skipped: recent rows muted/classified-as-noise — short list for visibility
 *   - perAccount: counters keyed by target_inbox
 *   - totals: 24h drafted/scanned counts
 *
 * Read-only — never mutates the DB.
 */

import { NextResponse } from "next/server";
import { join } from "node:path";
import { env } from "@/lib/env";
import { openLeadsDb } from "@/lib/leads/db";
import { withRouteAuth } from "@/lib/route-auth";
import type { LeadRow } from "@/lib/leads/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NOISE_CATEGORIES = new Set(["newsletter", "system", "spam"]);

interface DraftListEntry {
  id: string;
  fromName: string;
  fromEmail: string;
  subject: string;
  receivedAt: string;
  category: LeadRow["category"];
  rationale: string;
  draftReply: string;
  targetInbox: string;
  outlookDraftId: string | null;
  outlookDraftedAt: string | null;
  action: LeadRow["action"];
}

interface SkippedEntry {
  id: string;
  fromEmail: string;
  subject: string;
  receivedAt: string;
  category: LeadRow["category"];
  rationale: string;
  reason: "muted" | "classified-noise";
}

function toDraftEntry(lead: LeadRow): DraftListEntry {
  return {
    id: lead.id,
    fromName: lead.fromName,
    fromEmail: lead.fromEmail,
    subject: lead.subject,
    receivedAt: lead.receivedAt,
    category: lead.category,
    rationale: lead.rationale,
    draftReply: lead.draftReply ?? "",
    targetInbox: lead.targetInbox ?? "",
    outlookDraftId: lead.outlookDraftId ?? null,
    outlookDraftedAt: lead.outlookDraftedAt ?? null,
    action: lead.action,
  };
}

export const GET = withRouteAuth(async () => {
  const dbPath = join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
  const db = openLeadsDb(dbPath);
  try {
    const allPending = db.listLeads({ action: "pending", limit: 200 });
    const drafted: DraftListEntry[] = [];
    const awaitingPush: DraftListEntry[] = [];
    for (const lead of allPending) {
      if (!lead.draftReply || !lead.draftReply.trim()) continue;
      const entry = toDraftEntry(lead);
      if (lead.outlookDraftId) drafted.push(entry);
      else awaitingPush.push(entry);
    }

    // Skipped: most recent classified-as-noise leads. Useful for the user
    // to verify the classifier isn't dropping real mail. 10 is enough for
    // a glance — full audit lives in /api/leads/list.
    const skipped: SkippedEntry[] = db
      .listLeads({ limit: 100 })
      .filter((l) => NOISE_CATEGORIES.has(l.category))
      .slice(0, 10)
      .map((l) => ({
        id: l.id,
        fromEmail: l.fromEmail,
        subject: l.subject,
        receivedAt: l.receivedAt,
        category: l.category,
        rationale: l.rationale,
        reason: "classified-noise" as const,
      }));

    const perAccount = db.perAccountDraftStats();

    return NextResponse.json({
      ok: true,
      drafted,
      awaitingPush,
      skipped,
      perAccount,
      generatedAt: new Date().toISOString(),
    });
  } finally {
    db.close();
  }
});
