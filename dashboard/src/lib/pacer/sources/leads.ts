import { mkdirSync, writeFileSync, renameSync } from "node:fs";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { openLeadsDb, type LeadsDb } from "@/lib/leads/db";
import type { LeadCategory } from "@/lib/leads/types";
import { enqueueManyIfNew, type EnqueueInput } from "@/lib/pacer/queue";
import { readPacer, type ChannelKey } from "@/lib/pacer/settings";

// Memoise the leads sqlite handle. Previously every send re-opened sqlite,
// re-set WAL, ran CREATE TABLE IF NOT EXISTS, and PRAGMA table_info — and
// every pacer tick that touched a "leads" source did the same in
// enqueueFromLeads. With singleton handles the per-tick cost drops to a
// single prepared statement.
let cachedLeadsDb: LeadsDb | null = null;
let cachedLeadsDbPath: string | null = null;
function getLeadsDbSingleton(path: string): LeadsDb {
  if (cachedLeadsDb && cachedLeadsDbPath === path) return cachedLeadsDb;
  if (cachedLeadsDb) {
    try { cachedLeadsDb.close(); } catch { /* ignore */ }
  }
  cachedLeadsDb = openLeadsDb(path);
  cachedLeadsDbPath = path;
  return cachedLeadsDb;
}

/** Test/cleanup hook — close and clear the cached singleton. */
export function __resetLeadsDbForTests(): void {
  if (cachedLeadsDb) {
    try { cachedLeadsDb.close(); } catch { /* ignore */ }
  }
  cachedLeadsDb = null;
  cachedLeadsDbPath = null;
}

export interface EnqueueFromLeadsResult {
  considered: number;
  enqueued: number;
  skipped: number;
}

const LEAD_SOURCE_PREFIX = "lead:";

/** Returns the lead id encoded in a sourceRef like "lead:<uuid>", or null. */
export function leadIdFromSourceRef(sourceRef: string | undefined): string | null {
  if (!sourceRef || !sourceRef.startsWith(LEAD_SOURCE_PREFIX)) return null;
  return sourceRef.slice(LEAD_SOURCE_PREFIX.length) || null;
}

/**
 * After the worker auto-sends an item that came from the leads source, mirror
 * the same state transition the manual `/api/leads/act` route does:
 *   - mark the lead row `sent` with sentMessageId + draftReply
 *   - write an audit JSON under ~/Documents/openclaw-runs/leads
 * Without this, auto-sent leads stay `pending` and can be replied to twice.
 */
export async function markLeadSent(input: {
  leadId: string;
  sentMessageId?: string;
  body: string;
}): Promise<void> {
  const dbPath = join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
  const db = getLeadsDbSingleton(dbPath);
  const lead = db.getLeadById(input.leadId);
  if (!lead) return;
  db.updateLeadAction(lead.id, "sent", {
    sentMessageId: input.sentMessageId,
    draftReply: input.body,
  });
  // [D-26] Use async fs for the audit write. The worker `runLoop` awaits
  // markLeadSent after every send, so a sync write blocked the event loop
  // for the audit-dir IO duration — amplified when the audit dir lives on
  // iCloud/network storage.
  const auditDir = join(env.HOME, "Documents", "openclaw-runs", "leads");
  await fsp.mkdir(auditDir, { recursive: true });
  const sentAt = new Date().toISOString();
  const auditPath = join(auditDir, `${sentAt}-${lead.id}.json`);
  const tmp = `${auditPath}.tmp`;
  await fsp.writeFile(
    tmp,
    JSON.stringify(
      {
        leadId: lead.id,
        sentMessageId: input.sentMessageId,
        to: [lead.fromEmail],
        subject: lead.subject,
        draft: input.body,
        sentAt,
        source: "pacer-worker",
      },
      null,
      2,
    ),
  );
  await fsp.rename(tmp, auditPath);
}

// [D-26] Suppress unused-import lints for the previous sync helpers (kept
// imported for any external transitive consumer).
export const __syncFsHelpers = { mkdirSync, writeFileSync, renameSync };

/**
 * Pull pending leads above the configured confidence threshold and enqueue
 * them as outbound items. Currently only meaningful for the email channel —
 * the leads scanner reads inbound mail, so the outbound side mirrors back
 * a draft reply via Outlook.
 *
 * Idempotent on lead.id (sourceRef = "lead:<id>") so calling this on a tick
 * doesn't double-queue.
 */
export async function enqueueFromLeads(channel: ChannelKey): Promise<EnqueueFromLeadsResult> {
  if (channel !== "email") {
    return { considered: 0, enqueued: 0, skipped: 0 };
  }
  const cfg = readPacer(channel);
  if (cfg.source.kind !== "leads") {
    return { considered: 0, enqueued: 0, skipped: 0 };
  }
  const minConfidence = cfg.source.minConfidence;
  const allowedCategories = cfg.source.categories?.length
    ? new Set<LeadCategory>(cfg.source.categories as LeadCategory[])
    : null;

  const dbPath = join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
  const db = getLeadsDbSingleton(dbPath);
  let considered = 0;
  let enqueued = 0;
  let skipped = 0;
  const pending = db.listLeads({ action: "pending", limit: 200 });
  // Build the batch in a single pass, then enqueue all candidates under one
  // lock acquisition. The previous per-lead enqueueIfNew re-read the full
  // queue + sent JSONL on every iteration → O(N*(Q+S)) JSON.parses per tick.
  const candidates: EnqueueInput[] = [];
  for (const lead of pending) {
    considered += 1;
    if (lead.confidence < minConfidence) {
      skipped += 1;
      continue;
    }
    if (allowedCategories && !allowedCategories.has(lead.category)) {
      skipped += 1;
      continue;
    }
    if (!lead.draftReply) {
      // Lead hasn't been classified into something the model could draft.
      skipped += 1;
      continue;
    }
    candidates.push({
      recipient: lead.fromEmail,
      subject: `Re: ${lead.subject}`,
      body: lead.draftReply,
      sourceRef: `lead:${lead.id}`,
    });
  }
  const results = await enqueueManyIfNew("email", candidates);
  for (const r of results) {
    if (r) enqueued += 1;
    else skipped += 1;
  }
  return { considered, enqueued, skipped };
}
