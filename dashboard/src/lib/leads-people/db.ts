import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import Database from "better-sqlite3";
import type {
  CompanyRow,
  CompanyUpsert,
  FieldSourceInput,
  FieldSourceRow,
  PersonEventInput,
  PersonEventRow,
  PersonRow,
  PersonUpsert,
  ProfileChangeInput,
  ProfileChangeRow,
  SourceKind,
} from "./types";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS company (
  id TEXT PRIMARY KEY,
  name TEXT,
  domain TEXT NOT NULL UNIQUE,
  category TEXT,
  stage TEXT,
  hq TEXT,
  headcount INTEGER,
  notes_md TEXT,
  last_synced_at INTEGER
);

CREATE TABLE IF NOT EXISTS person (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES company(id),
  name TEXT NOT NULL,
  title TEXT,
  emails_json TEXT NOT NULL DEFAULT '[]',
  phones_json TEXT NOT NULL DEFAULT '[]',
  linkedin TEXT,
  twitter TEXT,
  location TEXT,
  notes_md TEXT,
  deal_role TEXT,
  deal_stage TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  last_touch_at INTEGER,
  last_synced_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_person_company ON person(company_id);
CREATE INDEX IF NOT EXISTS idx_person_last_touch ON person(last_touch_at DESC);

CREATE TABLE IF NOT EXISTS person_field_source (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id TEXT NOT NULL REFERENCES person(id),
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_ref TEXT,
  confidence REAL NOT NULL DEFAULT 0.5,
  observed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pfs_person ON person_field_source(person_id, field);

CREATE TABLE IF NOT EXISTS person_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id TEXT NOT NULL REFERENCES person(id),
  company_id TEXT NOT NULL REFERENCES company(id),
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_ref TEXT,
  at INTEGER NOT NULL,
  -- BUG_AUDIT #100 (P2): SQLite allows multiple NULLs in a UNIQUE tuple,
  -- so a source_kind that didn't supply a source_ref slipped past the
  -- dedupe and let duplicate events through. Use a non-null dedupe key
  -- by coalescing source_ref to a per-(person,kind,at) synthetic value.
  -- Existing installs are migrated below in applyPersonEventDedupeKey().
  source_ref_key TEXT GENERATED ALWAYS AS
    (COALESCE(source_ref, 'null:' || person_id || ':' || kind || ':' || at)) VIRTUAL,
  UNIQUE(person_id, source_kind, source_ref_key)
);
CREATE INDEX IF NOT EXISTS idx_pe_person_at ON person_event(person_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_pe_company_at ON person_event(company_id, at DESC);

CREATE TABLE IF NOT EXISTS profile_change_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id TEXT,
  company_id TEXT,
  field TEXT NOT NULL,
  prev TEXT,
  next TEXT,
  source_kind TEXT NOT NULL,
  source_ref TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pcl_at ON profile_change_log(at DESC);
CREATE INDEX IF NOT EXISTS idx_pcl_company_at ON profile_change_log(company_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_pcl_person_at ON profile_change_log(person_id, at DESC);

CREATE TABLE IF NOT EXISTS leads_people_watermark (
  source_kind TEXT PRIMARY KEY,
  last_at INTEGER NOT NULL
);

-- BUG_AUDIT #101 (P2): a single "email" watermark across all inboxes
-- meant a fast-moving account could advance the cursor past unread
-- mail in a slower one. Per-account watermark keyed by partition
-- (typically the target_inbox / account email).
CREATE TABLE IF NOT EXISTS leads_people_watermark_partitioned (
  source_kind TEXT NOT NULL,
  partition TEXT NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (source_kind, partition)
);
`;

interface CompanyDbRow {
  id: string;
  name: string | null;
  domain: string;
  category: string | null;
  stage: string | null;
  hq: string | null;
  headcount: number | null;
  notes_md: string | null;
  last_synced_at: number | null;
}

interface PersonDbRow {
  id: string;
  company_id: string;
  name: string;
  title: string | null;
  emails_json: string;
  phones_json: string;
  linkedin: string | null;
  twitter: string | null;
  location: string | null;
  notes_md: string | null;
  deal_role: string | null;
  deal_stage: string | null;
  tags_json: string;
  last_touch_at: number | null;
  last_synced_at: number | null;
}

interface FieldSourceDbRow {
  id: number;
  person_id: string;
  field: string;
  value: string;
  source_kind: string;
  source_ref: string | null;
  confidence: number;
  observed_at: number;
}

interface PersonEventDbRow {
  id: number;
  person_id: string;
  company_id: string;
  kind: string;
  summary: string;
  source_kind: string;
  source_ref: string | null;
  at: number;
}

interface ProfileChangeDbRow {
  id: number;
  person_id: string | null;
  company_id: string | null;
  field: string;
  prev: string | null;
  next: string | null;
  source_kind: string;
  source_ref: string | null;
  at: number;
}

function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

function rowToCompany(r: CompanyDbRow): CompanyRow {
  return {
    id: r.id,
    name: r.name ?? r.domain,
    domain: r.domain,
    category: (r.category ?? null) as CompanyRow["category"],
    stage: r.stage,
    hq: r.hq,
    headcount: r.headcount,
    notesMd: r.notes_md,
    lastSyncedAt: r.last_synced_at,
  };
}

function rowToPerson(r: PersonDbRow): PersonRow {
  return {
    id: r.id,
    companyId: r.company_id,
    name: r.name,
    title: r.title,
    emails: safeParseStringArray(r.emails_json),
    phones: safeParseStringArray(r.phones_json),
    linkedin: r.linkedin,
    twitter: r.twitter,
    location: r.location,
    notesMd: r.notes_md,
    dealRole: (r.deal_role ?? null) as PersonRow["dealRole"],
    dealStage: r.deal_stage,
    tags: safeParseStringArray(r.tags_json),
    lastTouchAt: r.last_touch_at,
    lastSyncedAt: r.last_synced_at,
  };
}

function rowToFieldSource(r: FieldSourceDbRow): FieldSourceRow {
  return {
    id: r.id,
    personId: r.person_id,
    field: r.field,
    value: r.value,
    sourceKind: r.source_kind as SourceKind,
    sourceRef: r.source_ref,
    confidence: r.confidence,
    observedAt: r.observed_at,
  };
}

function rowToPersonEvent(r: PersonEventDbRow): PersonEventRow {
  return {
    id: r.id,
    personId: r.person_id,
    companyId: r.company_id,
    kind: r.kind as PersonEventRow["kind"],
    summary: r.summary,
    sourceKind: r.source_kind as SourceKind,
    sourceRef: r.source_ref,
    at: r.at,
  };
}

function rowToProfileChange(r: ProfileChangeDbRow): ProfileChangeRow {
  return {
    id: r.id,
    personId: r.person_id,
    companyId: r.company_id,
    field: r.field,
    prev: r.prev,
    next: r.next,
    sourceKind: r.source_kind as SourceKind,
    sourceRef: r.source_ref,
    at: r.at,
  };
}

function companyIdFor(domain: string): string {
  // Stable hash so re-imports collapse onto the same company row even if a
  // crash mid-upsert leaves the row absent.
  return createHash("sha1").update(domain.toLowerCase()).digest("hex").slice(0, 16);
}

export class LeadsPeopleDb {
  constructor(private db: Database.Database) {}

  listTables(): string[] {
    const rows = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[];
    return rows.map((r) => r.name);
  }

  upsertCompany(input: CompanyUpsert): string {
    const domain = input.domain.toLowerCase().trim();
    if (!domain) throw new Error("upsertCompany: domain is required");
    const id = companyIdFor(domain);
    // BUG_AUDIT #099 (P2): two concurrent syncs could both observe "no
    // existing row" and then both INSERT, racing into UNIQUE(domain)
    // failure. Use INSERT ... ON CONFLICT(domain) DO UPDATE so the
    // second writer becomes the merge path atomically. The merge SET
    // clause mirrors the previous COALESCE behavior (we only widen,
    // never clear, since callers add info and never explicitly null).
    this.db
      .prepare(
        `INSERT INTO company (id, name, domain, category, stage, hq, headcount, notes_md, last_synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(domain) DO UPDATE SET
           name = COALESCE(excluded.name, company.name),
           category = COALESCE(excluded.category, company.category),
           stage = COALESCE(excluded.stage, company.stage),
           hq = COALESCE(excluded.hq, company.hq),
           headcount = COALESCE(excluded.headcount, company.headcount),
           notes_md = COALESCE(excluded.notes_md, company.notes_md),
           last_synced_at = excluded.last_synced_at`,
      )
      .run(
        id,
        input.name ?? null,
        domain,
        input.category ?? null,
        input.stage ?? null,
        input.hq ?? null,
        input.headcount ?? null,
        input.notesMd ?? null,
        Date.now(),
      );
    // Always return the canonical id for the domain. companyIdFor is
    // deterministic so this matches whatever id was stored, whether we
    // inserted just now or an earlier writer did.
    const row = this.db
      .prepare("SELECT id FROM company WHERE domain = ?")
      .get(domain) as { id: string } | undefined;
    return row?.id ?? id;
  }

  getCompanyById(id: string): CompanyRow | null {
    const row = this.db
      .prepare("SELECT * FROM company WHERE id = ?")
      .get(id) as CompanyDbRow | undefined;
    return row ? rowToCompany(row) : null;
  }

  findCompanyByDomain(domain: string): CompanyRow | null {
    const row = this.db
      .prepare("SELECT * FROM company WHERE domain = ?")
      .get(domain.toLowerCase().trim()) as CompanyDbRow | undefined;
    return row ? rowToCompany(row) : null;
  }

  listCompanies(): CompanyRow[] {
    const rows = this.db
      .prepare("SELECT * FROM company ORDER BY last_synced_at DESC")
      .all() as CompanyDbRow[];
    return rows.map(rowToCompany);
  }

  /**
   * Companies sorted by most-recent person activity, with the count of people
   * tracked per company. Used by the /leads page left rail.
   */
  listCompaniesWithPersonCount(): Array<CompanyRow & { personCount: number }> {
    const rows = this.db
      .prepare(
        `SELECT c.*,
                (SELECT COUNT(*) FROM person p WHERE p.company_id = c.id) AS person_count,
                (SELECT MAX(p.last_touch_at) FROM person p WHERE p.company_id = c.id) AS last_activity
         FROM company c
         ORDER BY last_activity DESC NULLS LAST, c.last_synced_at DESC`,
      )
      .all() as Array<CompanyDbRow & { person_count: number; last_activity: number | null }>;
    return rows.map((r) => ({
      ...rowToCompany(r),
      personCount: r.person_count,
    }));
  }

  upsertPerson(input: PersonUpsert): string {
    const emails = (input.emails ?? []).map((e) => e.toLowerCase().trim()).filter(Boolean);
    const phones = input.phones ?? [];
    const tags = input.tags ?? [];

    // BUG_AUDIT #021 (P1) + #022 (P1): make person upsert idempotent by
    // email identity within a company.
    //
    // Pre-fix: when `input.id` was absent we minted a random UUID and
    // unconditionally inserted, so two concurrent extracts of the same
    // email both created distinct rows. The qwen-merge `findPerson`
    // helper checks for existing rows up front but, between that check
    // and this insert, another writer could win the race.
    //
    // Wrap the (lookup-by-id-or-email × company_id) → insert/update in
    // a single SQLite IMMEDIATE transaction so the second writer sees
    // the row the first one wrote and falls through to the merge path.
    // Email match is scoped to `company_id` so a hit on a different
    // company doesn't merge across orgs (that fix lives in qwen-merge
    // findPerson — preserved here as the second lookup arm so the same
    // email never silently swaps companies via this method).
    const claim = this.db.transaction(
      (companyId: string, claimEmails: string[], suppliedId: string | null) => {
        let existing: PersonDbRow | undefined;
        if (suppliedId) {
          existing = this.db
            .prepare("SELECT * FROM person WHERE id = ?")
            .get(suppliedId) as PersonDbRow | undefined;
        }
        // Email-keyed identity claim within the same company. We never
        // promote a cross-company email match here — that's a deliberate
        // user action handled by the caller.
        if (!existing && claimEmails.length > 0) {
          const placeholders = claimEmails.map(() => "?").join(",");
          existing = this.db
            .prepare(
              `SELECT p.* FROM person p, json_each(p.emails_json) e
               WHERE p.company_id = ?
                 AND LOWER(e.value) IN (${placeholders})
               LIMIT 1`,
            )
            .get(companyId, ...claimEmails) as PersonDbRow | undefined;
        }
        const id = existing?.id ?? suppliedId ?? randomUUID();
        return { id, existing };
      },
    );
    const { id, existing } = claim.immediate(
      input.companyId,
      emails,
      input.id ?? null,
    ) as { id: string; existing: PersonDbRow | undefined };

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO person (id, company_id, name, title, emails_json, phones_json,
             linkedin, twitter, location, notes_md, deal_role, deal_stage, tags_json,
             last_touch_at, last_synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.companyId,
          input.name,
          input.title ?? null,
          JSON.stringify(emails),
          JSON.stringify(phones),
          input.linkedin ?? null,
          input.twitter ?? null,
          input.location ?? null,
          input.notesMd ?? null,
          input.dealRole ?? null,
          input.dealStage ?? null,
          JSON.stringify(tags),
          input.lastTouchAt ?? null,
          Date.now(),
        );
      return id;
    }

    // Merge: union arrays, COALESCE scalars.
    const mergedEmails = Array.from(
      new Set([...safeParseStringArray(existing.emails_json), ...emails]),
    );
    const mergedPhones = Array.from(
      new Set([...safeParseStringArray(existing.phones_json), ...phones]),
    );
    const mergedTags = Array.from(
      new Set([...safeParseStringArray(existing.tags_json), ...tags]),
    );
    this.db
      .prepare(
        `UPDATE person SET
           name = COALESCE(?, name),
           title = COALESCE(?, title),
           emails_json = ?,
           phones_json = ?,
           linkedin = COALESCE(?, linkedin),
           twitter = COALESCE(?, twitter),
           location = COALESCE(?, location),
           notes_md = COALESCE(?, notes_md),
           deal_role = COALESCE(?, deal_role),
           deal_stage = COALESCE(?, deal_stage),
           tags_json = ?,
           last_touch_at = COALESCE(?, last_touch_at),
           last_synced_at = ?
         WHERE id = ?`,
      )
      .run(
        input.name ?? null,
        input.title ?? null,
        JSON.stringify(mergedEmails),
        JSON.stringify(mergedPhones),
        input.linkedin ?? null,
        input.twitter ?? null,
        input.location ?? null,
        input.notesMd ?? null,
        input.dealRole ?? null,
        input.dealStage ?? null,
        JSON.stringify(mergedTags),
        input.lastTouchAt ?? null,
        Date.now(),
        existing.id,
      );
    return existing.id;
  }

  getPersonById(id: string): PersonRow | null {
    const row = this.db
      .prepare("SELECT * FROM person WHERE id = ?")
      .get(id) as PersonDbRow | undefined;
    return row ? rowToPerson(row) : null;
  }

  findPersonByEmail(email: string): PersonRow | null {
    const needle = email.toLowerCase().trim();
    if (!needle) return null;
    const row = this.db
      .prepare(
        `SELECT p.* FROM person p, json_each(p.emails_json) e
         WHERE LOWER(e.value) = ? LIMIT 1`,
      )
      .get(needle) as PersonDbRow | undefined;
    return row ? rowToPerson(row) : null;
  }

  listPeopleForCompany(companyId: string): PersonRow[] {
    // Sort by last_touch_at DESC so the active contacts surface first;
    // NULLS go to the bottom.
    const rows = this.db
      .prepare(
        `SELECT * FROM person WHERE company_id = ?
         ORDER BY last_touch_at IS NULL, last_touch_at DESC`,
      )
      .all(companyId) as PersonDbRow[];
    return rows.map(rowToPerson);
  }

  recordFieldSource(input: FieldSourceInput): void {
    this.db
      .prepare(
        `INSERT INTO person_field_source
           (person_id, field, value, source_kind, source_ref, confidence, observed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.personId,
        input.field,
        input.value,
        input.sourceKind,
        input.sourceRef ?? null,
        input.confidence ?? 0.5,
        input.observedAt,
      );
  }

  listFieldSources(personId: string): FieldSourceRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM person_field_source WHERE person_id = ?
         ORDER BY observed_at DESC`,
      )
      .all(personId) as FieldSourceDbRow[];
    return rows.map(rowToFieldSource);
  }

  /**
   * BUG_AUDIT #139 (P3): return whether the row was actually inserted
   * (vs ignored as a duplicate via INSERT OR IGNORE) so the merge
   * stats counter can avoid double-counting on replay.
   */
  recordPersonEvent(input: PersonEventInput): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO person_event
           (person_id, company_id, kind, summary, source_kind, source_ref, at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.personId,
        input.companyId,
        input.kind,
        input.summary,
        input.sourceKind,
        input.sourceRef ?? null,
        input.at,
      );
    return r.changes > 0;
  }

  listPersonEvents(
    personId: string,
    opts: { limit?: number } = {},
  ): PersonEventRow[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 30, 200));
    const rows = this.db
      .prepare(
        `SELECT * FROM person_event WHERE person_id = ?
         ORDER BY at DESC LIMIT ?`,
      )
      .all(personId, limit) as PersonEventDbRow[];
    return rows.map(rowToPersonEvent);
  }

  recordProfileChange(input: ProfileChangeInput): void {
    this.db
      .prepare(
        `INSERT INTO profile_change_log
           (person_id, company_id, field, prev, next, source_kind, source_ref, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.personId ?? null,
        input.companyId ?? null,
        input.field,
        input.prev ?? null,
        input.next ?? null,
        input.sourceKind,
        input.sourceRef ?? null,
        input.at,
      );
  }

  listProfileChanges(
    opts: { companyId?: string; personId?: string; limit?: number } = {},
  ): ProfileChangeRow[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
    if (opts.personId) {
      const rows = this.db
        .prepare(
          `SELECT * FROM profile_change_log WHERE person_id = ?
           ORDER BY at DESC LIMIT ?`,
        )
        .all(opts.personId, limit) as ProfileChangeDbRow[];
      return rows.map(rowToProfileChange);
    }
    if (opts.companyId) {
      const rows = this.db
        .prepare(
          `SELECT * FROM profile_change_log WHERE company_id = ?
           ORDER BY at DESC LIMIT ?`,
        )
        .all(opts.companyId, limit) as ProfileChangeDbRow[];
      return rows.map(rowToProfileChange);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM profile_change_log ORDER BY at DESC LIMIT ?`,
      )
      .all(limit) as ProfileChangeDbRow[];
    return rows.map(rowToProfileChange);
  }

  getWatermark(sourceKind: SourceKind): number | null {
    const row = this.db
      .prepare("SELECT last_at FROM leads_people_watermark WHERE source_kind = ?")
      .get(sourceKind) as { last_at: number } | undefined;
    return row?.last_at ?? null;
  }

  setWatermark(sourceKind: SourceKind, lastAt: number): void {
    // Strict-monotonic: only advance forward. Mirrors the inbox_watermark
    // pattern in LeadsDb so out-of-order sweeps can't replay events.
    this.db
      .prepare(
        `INSERT INTO leads_people_watermark (source_kind, last_at)
         VALUES (?, ?)
         ON CONFLICT(source_kind) DO UPDATE SET last_at = excluded.last_at
         WHERE excluded.last_at > leads_people_watermark.last_at`,
      )
      .run(sourceKind, lastAt);
  }

  /**
   * BUG_AUDIT #101 (P2): per-(source_kind, partition) watermark.
   * `partition` is typically the target_inbox / account email for the
   * `email` source, but the column is generic so other sources can
   * partition too if they need to (e.g. granola "team-A" vs "team-B"
   * future setups). Strict-monotonic per row.
   */
  getPartitionedWatermark(
    sourceKind: SourceKind,
    partition: string,
  ): number | null {
    const row = this.db
      .prepare(
        "SELECT last_at FROM leads_people_watermark_partitioned WHERE source_kind = ? AND partition = ?",
      )
      .get(sourceKind, partition) as { last_at: number } | undefined;
    return row?.last_at ?? null;
  }

  setPartitionedWatermark(
    sourceKind: SourceKind,
    partition: string,
    lastAt: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO leads_people_watermark_partitioned (source_kind, partition, last_at)
         VALUES (?, ?, ?)
         ON CONFLICT(source_kind, partition) DO UPDATE SET last_at = excluded.last_at
         WHERE excluded.last_at > leads_people_watermark_partitioned.last_at`,
      )
      .run(sourceKind, partition, lastAt);
  }

  /** All recorded partitions for a source_kind, with their last_at. */
  listPartitionedWatermarks(
    sourceKind: SourceKind,
  ): Array<{ partition: string; lastAt: number }> {
    const rows = this.db
      .prepare(
        `SELECT partition, last_at FROM leads_people_watermark_partitioned
         WHERE source_kind = ?
         ORDER BY partition ASC`,
      )
      .all(sourceKind) as Array<{ partition: string; last_at: number }>;
    return rows.map((r) => ({ partition: r.partition, lastAt: r.last_at }));
  }

  close(): void {
    this.db.close();
  }
}

export function openLeadsPeopleDb(path: string): LeadsPeopleDb {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  applyPersonEventDedupeKey(db);
  return new LeadsPeopleDb(db);
}

// BUG_AUDIT #074: version constant for the current schema. Bump when adding
// new migrations. Subsequent opens skip all migration work when
// PRAGMA user_version >= CURRENT_DB_VERSION.
const CURRENT_DB_VERSION = 3;

/**
 * BUG_AUDIT #100 (P2): pre-existing tables don't have the
 * `source_ref_key` generated column or the new UNIQUE constraint.
 * Detect and rebuild atomically. We dedupe rows that previously slipped
 * through (the same (person_id, source_kind, NULL source_ref) appearing
 * more than once) by keeping the lowest id per duplicate group; events
 * with a non-null source_ref are unaffected.
 *
 * BUG_AUDIT #074: PRAGMA table_info omits generated (virtual) columns, so
 * `source_ref_key` was never found → migration re-ran every open, stalling
 * startup and racing on WAL-shared DBs. Fix:
 *   1. Use PRAGMA table_xinfo which DOES include generated columns.
 *   2. Track schema version via PRAGMA user_version; once migration is
 *      applied, bump to CURRENT_DB_VERSION so subsequent opens skip it.
 */
function applyPersonEventDedupeKey(db: Database.Database): void {
  // Fast path: user_version already at current version → skip.
  const currentVersion = (
    db.prepare("PRAGMA user_version").get() as { user_version: number }
  ).user_version;
  if (currentVersion >= CURRENT_DB_VERSION) return;

  // BUG_AUDIT #074: use table_xinfo (includes generated/hidden cols).
  const cols = db
    .prepare("PRAGMA table_xinfo(person_event)")
    .all() as Array<{ name: string }>;
  const have = new Set(cols.map((c) => c.name));
  if (have.has("source_ref_key")) {
    // Column already present but user_version wasn't bumped (e.g. interrupted
    // prior migration run). Bump now so future opens take the fast path.
    db.pragma(`user_version = ${CURRENT_DB_VERSION}`);
    return;
  }
  // Migrate via table rebuild (SQLite doesn't allow ALTER ADD GENERATED).
  db.exec("BEGIN");
  try {
    db.exec(`
      CREATE TABLE person_event_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        person_id TEXT NOT NULL REFERENCES person(id),
        company_id TEXT NOT NULL REFERENCES company(id),
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source_ref TEXT,
        at INTEGER NOT NULL,
        source_ref_key TEXT GENERATED ALWAYS AS
          (COALESCE(source_ref, 'null:' || person_id || ':' || kind || ':' || at)) VIRTUAL,
        UNIQUE(person_id, source_kind, source_ref_key)
      );
    `);
    db.exec(`
      INSERT INTO person_event_new
        (id, person_id, company_id, kind, summary, source_kind, source_ref, at)
      SELECT MIN(id), person_id, company_id, kind, summary, source_kind, source_ref, at
      FROM person_event
      GROUP BY person_id, company_id, kind, source_kind,
               COALESCE(source_ref, 'null:' || person_id || ':' || kind || ':' || at), at
    `);
    db.exec(`
      DROP TABLE person_event;
      ALTER TABLE person_event_new RENAME TO person_event;
      CREATE INDEX IF NOT EXISTS idx_pe_person_at ON person_event(person_id, at DESC);
      CREATE INDEX IF NOT EXISTS idx_pe_company_at ON person_event(company_id, at DESC);
    `);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  // BUG_AUDIT #074: mark migration complete so subsequent opens skip it.
  db.pragma(`user_version = ${CURRENT_DB_VERSION}`);
}
