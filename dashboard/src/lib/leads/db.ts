import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type { LeadRow, MuteEntry, CostEntry } from "./types";

interface LeadDbRow {
  id: string;
  outlook_message_id: string;
  outlook_thread_id: string | null;
  received_at: string;
  from_name: string;
  from_email: string;
  from_domain: string;
  to_emails: string;
  subject: string;
  body_text: string;
  category: string;
  confidence: number;
  rationale: string;
  draft_reply: string | null;
  enrichment_json: string | null;
  action: string;
  acted_at: string | null;
  sent_message_id: string | null;
  target_inbox: string;
  created_at: string;
  outlook_draft_id: string | null;
  outlook_drafted_at: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  outlook_message_id TEXT NOT NULL,
  outlook_thread_id TEXT,
  received_at TEXT NOT NULL,
  from_name TEXT NOT NULL,
  from_email TEXT NOT NULL,
  from_domain TEXT NOT NULL,
  to_emails TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  category TEXT NOT NULL,
  confidence REAL NOT NULL,
  rationale TEXT NOT NULL,
  draft_reply TEXT,
  enrichment_json TEXT,
  action TEXT NOT NULL DEFAULT 'pending',
  acted_at TEXT,
  sent_message_id TEXT,
  target_inbox TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  outlook_draft_id TEXT,
  outlook_drafted_at TEXT,
  UNIQUE(target_inbox, outlook_message_id)
);
CREATE INDEX IF NOT EXISTS idx_leads_action ON leads(action);
CREATE INDEX IF NOT EXISTS idx_leads_received ON leads(received_at);
-- idx_leads_awaiting_outlook_draft is created in applyMigrations()
-- because pre-existing tables (without outlook_draft_id) won't accept
-- a partial index that references the column until the ALTER TABLE
-- runs.

CREATE TABLE IF NOT EXISTS mute_list (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pattern TEXT NOT NULL,
  pattern_type TEXT NOT NULL CHECK (pattern_type IN ('sender','domain','regex')),
  expires_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(pattern, pattern_type)
);

CREATE TABLE IF NOT EXISTS cost_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  model_id TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  surface TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cost_ts ON cost_ledger(ts);

CREATE TABLE IF NOT EXISTS inbox_watermark (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  highest_received_at TEXT
);

-- BUG-A2-3: per-inbox watermark so a newer message in inbox A doesn't
-- advance the global cursor past unread messages in inbox B. The legacy
-- single-row inbox_watermark table stays for backwards compatibility
-- (single-account installs) and is treated as the "" (empty inbox)
-- entry here.
CREATE TABLE IF NOT EXISTS inbox_watermark_per_inbox (
  target_inbox TEXT PRIMARY KEY,
  highest_received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hunter_cache (
  domain TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  cached_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alumni_contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT,
  grad_year INTEGER,
  major TEXT,
  employer TEXT,
  source_url TEXT NOT NULL UNIQUE,
  query_name TEXT NOT NULL,
  scraped_at TEXT NOT NULL,
  raw_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_alumni_query_name ON alumni_contacts(query_name);
CREATE INDEX IF NOT EXISTS idx_alumni_email ON alumni_contacts(email) WHERE email IS NOT NULL;
`;

function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw || typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

function rowToLead(r: LeadDbRow): LeadRow {
  return {
    id: r.id,
    outlookMessageId: r.outlook_message_id,
    outlookThreadId: r.outlook_thread_id,
    receivedAt: r.received_at,
    fromName: r.from_name,
    fromEmail: r.from_email,
    fromDomain: r.from_domain,
    // a single legacy/manually-edited row with malformed
    // to_emails JSON used to throw and crash listLeads/getLeadById,
    // breaking the whole leads UI. Fall back to [] so the row is still
    // viewable and the rest of the list renders.
    toEmails: safeParseStringArray(r.to_emails),
    subject: r.subject,
    bodyText: r.body_text,
    category: r.category as LeadRow["category"],
    confidence: r.confidence,
    rationale: r.rationale,
    draftReply: r.draft_reply,
    enrichmentJson: r.enrichment_json,
    action: r.action as LeadRow["action"],
    actedAt: r.acted_at,
    sentMessageId: r.sent_message_id,
    targetInbox: r.target_inbox ?? "",
    createdAt: r.created_at,
    outlookDraftId: r.outlook_draft_id ?? null,
    outlookDraftedAt: r.outlook_drafted_at ?? null,
  };
}

/**
 * Mute list cache. Inbound email sweeps call `matchesMute` for every message,
 * which used to re-query SQL + re-compile each regex. We cache the parsed mute
 * list (with pre-compiled RegExp) for a short TTL and bust on add/remove.
 */
interface MuteCacheEntry {
  expiresAt: number;
  entries: Array<{
    patternType: MuteEntry["patternType"];
    pattern: string;
    /** Pre-compiled regex. null when patternType !== "regex" or compile failed. */
    regex: RegExp | null;
  }>;
  /** Original MuteEntry rows, for the public listMutes() return shape. */
  rows: MuteEntry[];
}

const MUTE_CACHE_TTL_MS = 60_000;

export class LeadsDb {
  private readonly listTablesStmt: Database.Statement;
  private readonly insertLeadStmt: Database.Statement;
  private readonly getLeadByIdStmt: Database.Statement;
  private readonly hasLeadInInboxStmt: Database.Statement;
  private readonly listLeadsByActionStmt: Database.Statement;
  private readonly listLeadsAllStmt: Database.Statement;
  private readonly listLeadsAwaitingOutlookDraftStmt: Database.Statement;
  private readonly listLeadsAwaitingOutlookDraftForInboxStmt: Database.Statement;
  // Four prepared statements covering the 4 shape permutations of extras
  // (sentMessageId present/absent × draftReply present/absent). This avoids
  // the dynamic-SQL build that previously defeated prepared-statement reuse.
  private readonly updateLeadActionBaseStmt: Database.Statement;
  private readonly updateLeadActionSentStmt: Database.Statement;
  private readonly updateLeadActionDraftStmt: Database.Statement;
  private readonly updateLeadActionBothStmt: Database.Statement;
  private readonly addMuteStmt: Database.Statement;
  private readonly removeMuteStmt: Database.Statement;
  private readonly listMutesStmt: Database.Statement;
  private readonly recordCostStmt: Database.Statement;
  private readonly sumCostSinceStmt: Database.Statement;
  private readonly getInboxWatermarkStmt: Database.Statement;
  private readonly setInboxWatermarkStmt: Database.Statement;
  private readonly getHunterCacheStmt: Database.Statement;
  private readonly setHunterCacheStmt: Database.Statement;

  private muteCache: MuteCacheEntry | null = null;

  constructor(private db: Database.Database) {
    this.listTablesStmt = this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'hunter_cache' ORDER BY name",
    );
    this.insertLeadStmt = this.db.prepare(
      `INSERT OR IGNORE INTO leads (id, outlook_message_id, outlook_thread_id, received_at, from_name, from_email, from_domain, to_emails, subject, body_text, category, confidence, rationale, draft_reply, enrichment_json, action, acted_at, sent_message_id, target_inbox, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    this.getLeadByIdStmt = this.db.prepare("SELECT * FROM leads WHERE id = ?");
    // B-1: public dedupe lookup so callers (sweep) don't need to reach
    // into the private better-sqlite3 connection. Composite key matches
    // the UNIQUE(target_inbox, outlook_message_id) constraint.
    this.hasLeadInInboxStmt = this.db.prepare(
      "SELECT 1 FROM leads WHERE outlook_message_id = ? AND target_inbox = ?",
    );
    this.listLeadsByActionStmt = this.db.prepare(
      "SELECT * FROM leads WHERE action = ? ORDER BY received_at DESC LIMIT ?",
    );
    this.listLeadsAllStmt = this.db.prepare(
      "SELECT * FROM leads ORDER BY received_at DESC LIMIT ?",
    );
    this.listLeadsAwaitingOutlookDraftStmt = this.db.prepare(
      `SELECT * FROM leads
       WHERE action = 'pending'
         AND outlook_draft_id IS NULL
         AND draft_reply IS NOT NULL
         AND TRIM(draft_reply) <> ''
       ORDER BY received_at DESC
       LIMIT ?`,
    );
    this.listLeadsAwaitingOutlookDraftForInboxStmt = this.db.prepare(
      `SELECT * FROM leads
       WHERE action = 'pending'
         AND outlook_draft_id IS NULL
         AND draft_reply IS NOT NULL
         AND TRIM(draft_reply) <> ''
         AND target_inbox = ?
       ORDER BY received_at DESC
       LIMIT ?`,
    );
    this.updateLeadActionBaseStmt = this.db.prepare(
      "UPDATE leads SET action = ?, acted_at = ? WHERE id = ?",
    );
    this.updateLeadActionSentStmt = this.db.prepare(
      "UPDATE leads SET action = ?, acted_at = ?, sent_message_id = ? WHERE id = ?",
    );
    this.updateLeadActionDraftStmt = this.db.prepare(
      "UPDATE leads SET action = ?, acted_at = ?, draft_reply = ? WHERE id = ?",
    );
    this.updateLeadActionBothStmt = this.db.prepare(
      "UPDATE leads SET action = ?, acted_at = ?, sent_message_id = ?, draft_reply = ? WHERE id = ?",
    );
    this.addMuteStmt = this.db.prepare(
      "INSERT OR REPLACE INTO mute_list (pattern, pattern_type, expires_at, created_at) VALUES (?,?,?,?)",
    );
    this.removeMuteStmt = this.db.prepare("DELETE FROM mute_list WHERE id = ?");
    this.listMutesStmt = this.db.prepare(
      "SELECT * FROM mute_list WHERE expires_at IS NULL OR expires_at > ? ORDER BY created_at DESC",
    );
    this.recordCostStmt = this.db.prepare(
      "INSERT INTO cost_ledger (ts, model_id, input_tokens, output_tokens, cost_usd, surface) VALUES (?,?,?,?,?,?)",
    );
    this.sumCostSinceStmt = this.db.prepare(
      "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM cost_ledger WHERE ts >= ?",
    );
    this.getInboxWatermarkStmt = this.db.prepare(
      "SELECT highest_received_at FROM inbox_watermark WHERE id = 1",
    );
    // Strict-monotonic guard: only advance the watermark when the new value
    // is strictly greater. Without this, an out-of-order sweep could move
    // the cursor backward and replay already-processed mail.
    this.setInboxWatermarkStmt = this.db.prepare(
      `INSERT INTO inbox_watermark (id, highest_received_at)
         VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET
           highest_received_at = excluded.highest_received_at
         WHERE excluded.highest_received_at > inbox_watermark.highest_received_at
            OR inbox_watermark.highest_received_at IS NULL`,
    );
    this.getHunterCacheStmt = this.db.prepare(
      "SELECT payload, cached_at FROM hunter_cache WHERE domain = ?",
    );
    this.setHunterCacheStmt = this.db.prepare(
      "INSERT OR REPLACE INTO hunter_cache (domain, payload, cached_at) VALUES (?,?,?)",
    );
  }

  listTables(): string[] {
    const rows = this.listTablesStmt.all() as { name: string }[];
    return rows.map((r) => r.name);
  }

  /**
   * Insert a lead. Returns `true` if a new row was actually written,
   * `false` if a row with the same id already existed (INSERT OR IGNORE
   * silently dropped it). Callers should only fire side effects
   * (notify, count) when the return is `true`, otherwise concurrent
   * sweeps double-fire on the same Outlook message.
   */
  insertLead(lead: LeadRow): boolean {
    const info = this.insertLeadStmt.run(
      lead.id, lead.outlookMessageId, lead.outlookThreadId, lead.receivedAt, lead.fromName,
      lead.fromEmail, lead.fromDomain, JSON.stringify(lead.toEmails), lead.subject, lead.bodyText,
      lead.category, lead.confidence, lead.rationale, lead.draftReply, lead.enrichmentJson,
      lead.action, lead.actedAt, lead.sentMessageId, lead.targetInbox ?? "", lead.createdAt,
    );
    return info.changes > 0;
  }

  getLeadById(id: string): LeadRow | null {
    const row = this.getLeadByIdStmt.get(id) as LeadDbRow | undefined;
    return row ? rowToLead(row) : null;
  }

  /**
   * B-1: per-inbox existence check. Used by the sweep to dedupe
   * incoming Outlook messages against already-stored leads. Composite
   * key (outlook_message_id, target_inbox) matches the schema's UNIQUE
   * constraint and avoids cross-account collisions on the same id.
   */
  hasLeadInInbox(outlookMessageId: string, targetInbox: string): boolean {
    return Boolean(this.hasLeadInInboxStmt.get(outlookMessageId, targetInbox));
  }

  listLeads(opts: { action?: LeadRow["action"]; limit?: number } = {}): LeadRow[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
    const rows = opts.action
      ? (this.listLeadsByActionStmt.all(opts.action, limit) as LeadDbRow[])
      : (this.listLeadsAllStmt.all(limit) as LeadDbRow[]);
    return rows.map(rowToLead);
  }

  /**
   * BUG_AUDIT #023 (P1): paged forward-walk of leads received strictly
   * after `sinceIso`, used by the leads-people email sync so it can
   * exhaust an arbitrarily long backlog instead of capping at 500 and
   * permanently skipping older in-scope rows.
   *
   * Sorted ASCENDING by `received_at` (then `id` for tie-break) so the
   * caller can advance a watermark page by page. When `categories` is
   * supplied we filter at the SQL layer to keep the page tight even on
   * mostly-out-of-scope inboxes.
   *
   * `cap` is a soft limit on the total rows we'll return per call to
   * keep memory bounded even if the caller forgets to page. Default is
   * generous (10k) so a single tick can plough through a multi-day
   * outage backlog.
   */
  listLeadsAfter(opts: {
    sinceIso?: string | null;
    categories?: ReadonlyArray<LeadRow["category"]>;
    pageSize?: number;
    cap?: number;
  } = {}): LeadRow[] {
    const since = opts.sinceIso && opts.sinceIso.trim() ? opts.sinceIso : "0";
    const pageSize = Math.max(1, Math.min(opts.pageSize ?? 500, 1000));
    const cap = Math.max(pageSize, Math.min(opts.cap ?? 10_000, 100_000));
    const all: LeadRow[] = [];
    let cursorIso = since;
    let cursorId: string | null = null;
    // Either filter on a list of categories or accept all.
    const cats = opts.categories;
    while (all.length < cap) {
      let rows: LeadDbRow[];
      if (cats && cats.length > 0) {
        const placeholders = cats.map(() => "?").join(",");
        const sql = cursorId
          ? `SELECT * FROM leads
             WHERE category IN (${placeholders})
               AND ((received_at > ?) OR (received_at = ? AND id > ?))
             ORDER BY received_at ASC, id ASC
             LIMIT ?`
          : `SELECT * FROM leads
             WHERE category IN (${placeholders})
               AND received_at > ?
             ORDER BY received_at ASC, id ASC
             LIMIT ?`;
        const params: (string | number)[] = [...cats];
        if (cursorId) params.push(cursorIso, cursorIso, cursorId, pageSize);
        else params.push(cursorIso, pageSize);
        rows = this.db.prepare(sql).all(...params) as LeadDbRow[];
      } else {
        const sql = cursorId
          ? `SELECT * FROM leads
             WHERE (received_at > ?) OR (received_at = ? AND id > ?)
             ORDER BY received_at ASC, id ASC
             LIMIT ?`
          : `SELECT * FROM leads
             WHERE received_at > ?
             ORDER BY received_at ASC, id ASC
             LIMIT ?`;
        const params: (string | number)[] = cursorId
          ? [cursorIso, cursorIso, cursorId, pageSize]
          : [cursorIso, pageSize];
        rows = this.db.prepare(sql).all(...params) as LeadDbRow[];
      }
      if (rows.length === 0) break;
      for (const r of rows) all.push(rowToLead(r));
      const last = rows[rows.length - 1];
      cursorIso = last.received_at;
      cursorId = last.id;
      if (rows.length < pageSize) break;
    }
    return all;
  }

  updateLeadAction(id: string, action: LeadRow["action"], extras: { sentMessageId?: string; draftReply?: string } = {}): void {
    // Explicit set semantics: if the key is PRESENT (even with undefined→null), write it; absent → leave alone.
    // We dispatch to one of four prepared statements covering every present/absent combination.
    const ts = new Date().toISOString();
    const hasSent = "sentMessageId" in extras;
    const hasDraft = "draftReply" in extras;
    if (hasSent && hasDraft) {
      this.updateLeadActionBothStmt.run(action, ts, extras.sentMessageId ?? null, extras.draftReply ?? null, id);
    } else if (hasSent) {
      this.updateLeadActionSentStmt.run(action, ts, extras.sentMessageId ?? null, id);
    } else if (hasDraft) {
      this.updateLeadActionDraftStmt.run(action, ts, extras.draftReply ?? null, id);
    } else {
      this.updateLeadActionBaseStmt.run(action, ts, id);
    }
  }

  /**
   * B-4: revert any `sending` rows whose claim is older than
   * `staleAfterMs` back to `pending`. The send route claims
   * pending → sending atomically before calling Outlook; if the process
   * crashes between the claim and the success/failure revert, the row is
   * stuck in `sending` and the list/UI never re-surfaces it. This sweep
   * is called on every list-leads request as a self-healing step. The
   * staleness threshold defaults to 5 minutes (longer than the
   * 30-second osascript send timeout but well below human attention
   * span on a stalled UI).
   *
   * Returns the number of recovered rows.
   */
  recoverStaleSending(staleAfterMs = 5 * 60 * 1000): number {
    const cutoff = new Date(Date.now() - staleAfterMs).toISOString();
    const r = this.db
      .prepare(
        "UPDATE leads SET action = 'pending', acted_at = ? WHERE action = 'sending' AND (acted_at IS NULL OR acted_at < ?)",
      )
      .run(new Date().toISOString(), cutoff);
    return r.changes;
  }

  /**
   * Conditional state transition — UPDATE only fires if the lead is
   * currently in `expectedFrom`. Returns the number of affected rows
   * (1 = transition won, 0 = lost the race or wrong status). Used by
   * the lead send path to claim `pending → sending` atomically and
   * reject duplicate sends.
   */
  transitionLeadAction(
    id: string,
    expectedFrom: LeadRow["action"],
    nextAction: LeadRow["action"],
    extras: { sentMessageId?: string; draftReply?: string } = {},
  ): number {
    const r = this.db.prepare(
      "UPDATE leads SET action = ?, acted_at = ?, sent_message_id = COALESCE(?, sent_message_id), draft_reply = COALESCE(?, draft_reply) WHERE id = ? AND action = ?",
    ).run(
      nextAction,
      new Date().toISOString(),
      extras.sentMessageId ?? null,
      extras.draftReply ?? null,
      id,
      expectedFrom,
    );
    return r.changes;
  }

  /**
   * Per-account counters for the drafts dashboard. Returns one row per
   * `target_inbox` (account email) with how many leads were inserted
   * vs. how many got a draft pushed to Outlook.
   *
   * Note: "scanned" is leads-inserted, not raw inbox messages — sweep
   * filters happen before insert. For raw scan counts we'd need to
   * track them in audit events.
   */
  /**
   * BUG_AUDIT #135 (P3): full-table action histogram via SQL GROUP BY.
   * The dashboard's live counts used to derive this from
   * `listLeads({limit:500})` which underreported any installation
   * with more than 500 total leads. SQL GROUP BY runs in O(rows) but
   * returns constant memory (one row per distinct action).
   */
  countLeadsByActionAll(): Record<string, number> {
    const rows = this.db
      .prepare("SELECT action, COUNT(*) AS n FROM leads GROUP BY action")
      .all() as Array<{ action: string; n: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.action] = r.n;
    return out;
  }

  perAccountDraftStats(): Array<{
    targetInbox: string;
    leadsInserted: number;
    draftsPushed: number;
    draftsQueued: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT target_inbox AS ti,
                COUNT(*) AS inserted,
                SUM(CASE WHEN outlook_draft_id IS NOT NULL THEN 1 ELSE 0 END) AS pushed,
                SUM(CASE
                  WHEN action = 'pending'
                   AND outlook_draft_id IS NULL
                   AND draft_reply IS NOT NULL
                   AND TRIM(draft_reply) <> ''
                  THEN 1 ELSE 0
                END) AS queued
         FROM leads
         GROUP BY target_inbox
         ORDER BY ti ASC`,
      )
      .all() as Array<{ ti: string; inserted: number; pushed: number; queued: number }>;
    return rows.map((r) => ({
      targetInbox: r.ti ?? "",
      leadsInserted: r.inserted,
      draftsPushed: r.pushed,
      draftsQueued: r.queued,
    }));
  }

  /**
   * Pending leads that have a generated draft body but have not yet been
   * pushed to Outlook's Drafts folder. The draft pusher consumes this list
   * each sweep tick and calls `saveDraftViaOutlook` per row.
   *
   * Filter rules:
   *   action = 'pending' — discarded/sent rows skip
   *   draft_reply IS NOT NULL AND non-empty
   *   outlook_draft_id IS NULL — already-pushed rows skip (idempotency)
   */
  listLeadsAwaitingOutlookDraft(opts: { limit?: number; targetInbox?: string } = {}): LeadRow[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    const targetInbox =
      typeof opts.targetInbox === "string" ? opts.targetInbox.trim().toLowerCase() : "";
    const rows = targetInbox
      ? (this.listLeadsAwaitingOutlookDraftForInboxStmt.all(targetInbox, limit) as LeadDbRow[])
      : (this.listLeadsAwaitingOutlookDraftStmt.all(limit) as LeadDbRow[]);
    return rows.map(rowToLead);
  }

  /**
   * Record that a draft has been pushed to Outlook. `outlookDraftId` is
   * Outlook's local message id (returned by `saveDraftViaOutlook`).
   * Idempotent: re-calling overwrites the timestamp but the pusher only
   * runs once per row because `listLeadsAwaitingOutlookDraft` filters on
   * `outlook_draft_id IS NULL`.
   */
  setLeadOutlookDraft(leadId: string, outlookDraftId: string): void {
    this.db
      .prepare(
        "UPDATE leads SET outlook_draft_id = ?, outlook_drafted_at = ? WHERE id = ?",
      )
      .run(outlookDraftId, new Date().toISOString(), leadId);
  }

  /**
   * BUG_AUDIT #024 (P1): atomically claim a lead for Outlook draft
   * creation. Sets `outlook_draft_id` to a sentinel "pending:<token>"
   * value if and only if the row currently has NULL. Returns true when
   * the caller won the claim. The next worker observing the row sees
   * the non-null sentinel and skips it — `listLeadsAwaitingOutlookDraft`
   * already filters on `outlook_draft_id IS NULL`, so the windowed read
   * + this conditional write together form an atomic claim.
   *
   * Use `releaseLeadDraftClaim` if the external send fails so the row
   * is eligible for the next sweep instead of being permanently
   * marked "in flight".
   */
  claimLeadDraftPush(leadId: string, claimToken: string): boolean {
    const r = this.db
      .prepare(
        `UPDATE leads
           SET outlook_draft_id = ?
         WHERE id = ?
           AND outlook_draft_id IS NULL`,
      )
      .run(`pending:${claimToken}`, leadId);
    return r.changes > 0;
  }

  /** Release a pending claim — sets outlook_draft_id back to NULL. */
  releaseLeadDraftClaim(leadId: string, claimToken: string): void {
    this.db
      .prepare(
        `UPDATE leads
           SET outlook_draft_id = NULL
         WHERE id = ?
           AND outlook_draft_id = ?`,
      )
      .run(leadId, `pending:${claimToken}`);
  }

  /**
   * Clear an Outlook draft pointer — used when the draft was deleted from
   * Outlook (e.g. user discarded it manually) and we want the pusher to
   * recreate it on the next sweep.
   */
  clearLeadOutlookDraft(leadId: string): void {
    this.db
      .prepare(
        "UPDATE leads SET outlook_draft_id = NULL, outlook_drafted_at = NULL WHERE id = ?",
      )
      .run(leadId);
  }

  addMute(entry: { pattern: string; patternType: MuteEntry["patternType"]; ttlHours?: number }): void {
    const expiresAt = entry.ttlHours ? new Date(Date.now() + entry.ttlHours * 3600_000).toISOString() : null;
    this.addMuteStmt.run(entry.pattern.toLowerCase(), entry.patternType, expiresAt, new Date().toISOString());
    this.muteCache = null;
  }

  removeMute(id: number): void {
    this.removeMuteStmt.run(id);
    this.muteCache = null;
  }

  listMutes(): MuteEntry[] {
    return this.getMuteCache().rows;
  }

  /**
   * Cached mute list (TTL=60s). Pre-compiles each regex pattern up front so a
   * busy `matchesMute` loop doesn't re-compile the same RegExp per inbound
   * email. Cache is busted by addMute/removeMute so explicit user edits take
   * effect immediately.
   */
  private getMuteCache(): MuteCacheEntry {
    const now = Date.now();
    if (this.muteCache && this.muteCache.expiresAt > now) {
      return this.muteCache;
    }
    type Row = { id: number; pattern: string; pattern_type: string; expires_at: string | null; created_at: string };
    const rows = this.listMutesStmt.all(new Date().toISOString()) as Row[];
    const muteRows: MuteEntry[] = rows.map((r) => ({
      id: r.id,
      pattern: r.pattern,
      patternType: r.pattern_type as MuteEntry["patternType"],
      expiresAt: r.expires_at,
      createdAt: r.created_at,
    }));
    const entries = muteRows.map((m) => {
      let regex: RegExp | null = null;
      if (m.patternType === "regex") {
        try {
          regex = new RegExp(m.pattern, "i");
        } catch {
          // invalid regex — skip rather than throw on every sweep
          regex = null;
        }
      }
      return { patternType: m.patternType, pattern: m.pattern, regex };
    });
    this.muteCache = { expiresAt: now + MUTE_CACHE_TTL_MS, entries, rows: muteRows };
    return this.muteCache;
  }

  /** Test hook: clear the mute cache regardless of TTL. */
  __invalidateMuteCacheForTests(): void {
    this.muteCache = null;
  }

  matchesMute(input: { fromEmail: string; fromDomain: string }): boolean {
    const fromEmail = input.fromEmail.toLowerCase();
    const fromDomain = input.fromDomain.toLowerCase();
    for (const m of this.getMuteCache().entries) {
      if (m.patternType === "sender" && m.pattern === fromEmail) return true;
      if (m.patternType === "domain" && (fromDomain === m.pattern || fromDomain.endsWith("." + m.pattern))) return true;
      if (m.patternType === "regex" && m.regex && m.regex.test(fromEmail)) return true;
    }
    return false;
  }

  recordCost(entry: Omit<CostEntry, "id">): void {
    this.recordCostStmt.run(entry.ts, entry.modelId, entry.inputTokens, entry.outputTokens, entry.costUsd, entry.surface);
  }

  sumCostSince(sinceIso: string): number {
    const r = this.sumCostSinceStmt.get(sinceIso) as { total: number };
    return r.total;
  }

  getInboxWatermark(): string | null {
    const r = this.getInboxWatermarkStmt.get() as { highest_received_at: string | null } | undefined;
    return r?.highest_received_at ?? null;
  }

  /**
   * Per-inbox watermark accessors. BUG-A2-3.
   */
  getInboxWatermarkFor(targetInbox: string): string | null {
    const r = this.db
      .prepare(
        "SELECT highest_received_at FROM inbox_watermark_per_inbox WHERE target_inbox = ?",
      )
      .get(targetInbox) as { highest_received_at: string } | undefined;
    return r?.highest_received_at ?? null;
  }

  setInboxWatermarkFor(targetInbox: string, iso: string): void {
    this.db
      .prepare(
        `INSERT INTO inbox_watermark_per_inbox (target_inbox, highest_received_at)
         VALUES (?, ?)
         ON CONFLICT(target_inbox) DO UPDATE SET
           highest_received_at = excluded.highest_received_at
         WHERE excluded.highest_received_at > inbox_watermark_per_inbox.highest_received_at`,
      )
      .run(targetInbox, iso);
  }

  /** All per-inbox watermark values. Used by sweep to read the oldest. */
  allInboxWatermarks(): string[] {
    const rows = this.db
      .prepare("SELECT highest_received_at FROM inbox_watermark_per_inbox")
      .all() as Array<{ highest_received_at: string }>;
    return rows.map((r) => r.highest_received_at);
  }

  setInboxWatermark(iso: string): void {
    this.setInboxWatermarkStmt.run(iso);
  }

  getHunterCache(domain: string): { payload: unknown; cachedAt: string } | null {
    type Row = { payload: string; cached_at: string };
    const r = this.getHunterCacheStmt.get(domain.toLowerCase()) as Row | undefined;
    if (!r) return null;
    try { return { payload: JSON.parse(r.payload), cachedAt: r.cached_at }; } catch { return null; }
  }

  setHunterCache(domain: string, payload: unknown): void {
    this.setHunterCacheStmt.run(domain.toLowerCase(), JSON.stringify(payload), new Date().toISOString());
  }

  /**
   * Upsert an alumni contact and report whether the row was newly inserted
   * vs. updated. previously the orchestrator counted every call
   * as a "rowsPersisted" because this always returned a row, masking the
   * fact that a re-run of the same lookup persisted zero new contacts.
   */
  upsertAlumniContact(c: AlumniContactInput): { row: AlumniContactRow; inserted: boolean } {
    const scrapedAt = c.scrapedAt ?? new Date().toISOString();
    // Wrap the existence check + upsert in a transaction so two processes
    // (e.g. a CLI re-run + a dashboard scrape) can't both observe "not
    // existed" and both report a false `inserted: true` for the same URL.
    // BEGIN IMMEDIATE acquires the write lock at txn start, serializing
    // the whole sequence at the SQLite level.
    return this.db.transaction((row: AlumniContactInput): { row: AlumniContactRow; inserted: boolean } => {
      const existed = Boolean(
        this.db.prepare("SELECT 1 FROM alumni_contacts WHERE source_url = ?").get(row.sourceUrl),
      );
      this.db.prepare(
        `INSERT INTO alumni_contacts (name, email, grad_year, major, employer, source_url, query_name, scraped_at, raw_json)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(source_url) DO UPDATE SET
           name = excluded.name,
           email = COALESCE(excluded.email, alumni_contacts.email),
           grad_year = COALESCE(excluded.grad_year, alumni_contacts.grad_year),
           major = COALESCE(excluded.major, alumni_contacts.major),
           employer = COALESCE(excluded.employer, alumni_contacts.employer),
           query_name = excluded.query_name,
           scraped_at = excluded.scraped_at,
           raw_json = COALESCE(excluded.raw_json, alumni_contacts.raw_json)`,
      ).run(
        row.name, row.email ?? null, row.gradYear ?? null, row.major ?? null, row.employer ?? null,
        row.sourceUrl, row.queryName, scrapedAt, row.rawJson ?? null,
      );
      const fetched = this.db.prepare("SELECT * FROM alumni_contacts WHERE source_url = ?").get(row.sourceUrl) as AlumniDbRow;
      return { row: rowToAlumni(fetched), inserted: !existed };
    }).immediate(c);
  }

  findAlumniByQueryName(queryName: string): AlumniContactRow[] {
    const rows = this.db.prepare(
      "SELECT * FROM alumni_contacts WHERE query_name = ? ORDER BY scraped_at DESC",
    ).all(queryName) as AlumniDbRow[];
    return rows.map(rowToAlumni);
  }

  listAlumniContacts(opts: { withEmailOnly?: boolean; limit?: number } = {}): AlumniContactRow[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 200, 5000));
    const sql = opts.withEmailOnly
      ? "SELECT * FROM alumni_contacts WHERE email IS NOT NULL ORDER BY scraped_at DESC LIMIT ?"
      : "SELECT * FROM alumni_contacts ORDER BY scraped_at DESC LIMIT ?";
    const rows = this.db.prepare(sql).all(limit) as AlumniDbRow[];
    return rows.map(rowToAlumni);
  }

  countAlumniContacts(): { total: number; withEmail: number } {
    const total = (this.db.prepare("SELECT COUNT(*) AS n FROM alumni_contacts").get() as { n: number }).n;
    const withEmail = (this.db.prepare("SELECT COUNT(*) AS n FROM alumni_contacts WHERE email IS NOT NULL").get() as { n: number }).n;
    return { total, withEmail };
  }

  close(): void {
    this.db.close();
  }
}

interface AlumniDbRow {
  id: number;
  name: string;
  email: string | null;
  grad_year: number | null;
  major: string | null;
  employer: string | null;
  source_url: string;
  query_name: string;
  scraped_at: string;
  raw_json: string | null;
}

export interface AlumniContactRow {
  id: number;
  name: string;
  email: string | null;
  gradYear: number | null;
  major: string | null;
  employer: string | null;
  sourceUrl: string;
  queryName: string;
  scrapedAt: string;
  rawJson: string | null;
}

export interface AlumniContactInput {
  name: string;
  email?: string | null;
  gradYear?: number | null;
  major?: string | null;
  employer?: string | null;
  sourceUrl: string;
  queryName: string;
  scrapedAt?: string;
  rawJson?: string | null;
}

function rowToAlumni(r: AlumniDbRow): AlumniContactRow {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    gradYear: r.grad_year,
    major: r.major,
    employer: r.employer,
    sourceUrl: r.source_url,
    queryName: r.query_name,
    scrapedAt: r.scraped_at,
    rawJson: r.raw_json,
  };
}

function applyMigrations(db: Database.Database): void {
  // Idempotent: only ALTER if the column is missing. On first run after the
  // multi-account leads landing this adds target_inbox to existing rows
  // with a default empty string (legacy behavior — single-inbox callers).
  const cols = db
    .prepare("PRAGMA table_info(leads)")
    .all() as Array<{ name: string }>;
  const have = new Set(cols.map((c) => c.name));
  if (!have.has("target_inbox")) {
    db.exec(
      "ALTER TABLE leads ADD COLUMN target_inbox TEXT NOT NULL DEFAULT ''",
    );
  }
  if (!have.has("outlook_draft_id")) {
    db.exec("ALTER TABLE leads ADD COLUMN outlook_draft_id TEXT");
  }
  if (!have.has("outlook_drafted_at")) {
    db.exec("ALTER TABLE leads ADD COLUMN outlook_drafted_at TEXT");
  }
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_leads_awaiting_outlook_draft
       ON leads(action, outlook_draft_id, draft_reply)
       WHERE action = 'pending' AND outlook_draft_id IS NULL AND draft_reply IS NOT NULL`,
  );

  // BUG-A2-8 migration: drop the global `outlook_message_id` UNIQUE
  // constraint and replace it with a composite UNIQUE(target_inbox,
  // outlook_message_id). SQLite doesn't support DROP CONSTRAINT, so we
  // recreate the table. Detection: introspect the indexes on `leads`
  // and look for an auto-index keyed only on outlook_message_id with
  // origin='u' (UNIQUE). If found, run the migration.
  const indexes = db
    .prepare("PRAGMA index_list('leads')")
    .all() as Array<{ name: string; unique: number; origin: string }>;
  const needsMigration = indexes.some((ix) => {
    if (ix.unique !== 1 || ix.origin !== "u") return false;
    const cols = db.prepare(`PRAGMA index_info(${JSON.stringify(ix.name)})`).all() as Array<{ name: string }>;
    return cols.length === 1 && cols[0]?.name === "outlook_message_id";
  });
  if (needsMigration) {
    // Wrap in a transaction so a partial migration doesn't leave the DB
    // half-migrated.
    db.exec("BEGIN TRANSACTION");
    try {
      // Detect whether the current `leads` table already has the
      // outlook_draft columns (added by the column-level migration above).
      // Both branches preserve them so this dedupe-constraint migration
      // never drops the new columns.
      const preCols = db
        .prepare("PRAGMA table_info(leads)")
        .all() as Array<{ name: string }>;
      const hadDraftCols = new Set(preCols.map((c) => c.name)).has(
        "outlook_draft_id",
      );
      db.exec(`
        CREATE TABLE leads_new (
          id TEXT PRIMARY KEY,
          outlook_message_id TEXT NOT NULL,
          outlook_thread_id TEXT,
          received_at TEXT NOT NULL,
          from_name TEXT NOT NULL,
          from_email TEXT NOT NULL,
          from_domain TEXT NOT NULL,
          to_emails TEXT NOT NULL,
          subject TEXT NOT NULL,
          body_text TEXT NOT NULL,
          category TEXT NOT NULL,
          confidence REAL NOT NULL,
          rationale TEXT NOT NULL,
          draft_reply TEXT,
          enrichment_json TEXT,
          action TEXT NOT NULL DEFAULT 'pending',
          acted_at TEXT,
          sent_message_id TEXT,
          target_inbox TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          outlook_draft_id TEXT,
          outlook_drafted_at TEXT,
          UNIQUE(target_inbox, outlook_message_id)
        );
      `);
      if (hadDraftCols) {
        db.exec(`
          INSERT INTO leads_new SELECT
            id, outlook_message_id, outlook_thread_id, received_at, from_name,
            from_email, from_domain, to_emails, subject, body_text, category,
            confidence, rationale, draft_reply, enrichment_json, action,
            acted_at, sent_message_id, target_inbox, created_at,
            outlook_draft_id, outlook_drafted_at
          FROM leads;
        `);
      } else {
        db.exec(`
          INSERT INTO leads_new (
            id, outlook_message_id, outlook_thread_id, received_at, from_name,
            from_email, from_domain, to_emails, subject, body_text, category,
            confidence, rationale, draft_reply, enrichment_json, action,
            acted_at, sent_message_id, target_inbox, created_at
          ) SELECT
            id, outlook_message_id, outlook_thread_id, received_at, from_name,
            from_email, from_domain, to_emails, subject, body_text, category,
            confidence, rationale, draft_reply, enrichment_json, action,
            acted_at, sent_message_id, target_inbox, created_at
          FROM leads;
        `);
      }
      db.exec(`
        DROP TABLE leads;
        ALTER TABLE leads_new RENAME TO leads;
        CREATE INDEX IF NOT EXISTS idx_leads_action ON leads(action);
        CREATE INDEX IF NOT EXISTS idx_leads_received ON leads(received_at);
      `);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}

export function openLeadsDb(path: string): LeadsDb {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);
  applyMigrations(db);
  return new LeadsDb(db);
}
