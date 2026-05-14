// SQLite layer for the Origami lead-gen agent. Mirrors the
// `src/lib/leads/db.ts` pattern: raw schema string + prepared
// statements + WAL + idempotent open.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type {
  Run,
  RunStatus,
  Shard,
  ShardStatus,
  Company,
  CompanyStatus,
  Person,
  CostEvent,
  CostStep,
  CostProvider,
  AuditVerdictKind,
  Confidence,
  CrossVerifyOutcome,
  LinkedInActivity,
  EmailEvidence,
  EmailProviderVote,
} from "./types";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  prompt TEXT NOT NULL,
  plan_json TEXT,
  target_count INTEGER NOT NULL DEFAULT 300,
  shard_count INTEGER NOT NULL DEFAULT 10,
  status TEXT NOT NULL,
  error TEXT,
  total_cost_usd REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE TABLE IF NOT EXISTS shards (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  idx INTEGER NOT NULL,
  lens TEXT NOT NULL,
  status TEXT NOT NULL,
  companies_returned INTEGER DEFAULT 0,
  duration_ms INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS companies (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  name TEXT NOT NULL,
  domain TEXT,
  headcount_estimate INTEGER,
  why_fit TEXT,
  sources_json TEXT,
  domain_verified INTEGER NOT NULL DEFAULT 0,
  domain_verify_status INTEGER,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS people (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  company_id TEXT NOT NULL REFERENCES companies(id),
  first_name TEXT,
  last_name TEXT,
  title TEXT,
  linkedin_url TEXT,
  linkedin_url_alt TEXT,
  location TEXT,
  linkedin_activity TEXT,
  research_json TEXT,
  confidence TEXT,
  cross_verified INTEGER NOT NULL DEFAULT 0,
  cross_verify_outcome TEXT,
  audit_trust INTEGER,
  audit_verdict TEXT,
  audit_red_flags_json TEXT,
  verified INTEGER NOT NULL DEFAULT 0,
  fit_score INTEGER,
  fit_reason TEXT,
  email TEXT,
  email_candidate TEXT,
  email_status TEXT NOT NULL DEFAULT 'unknown',
  email_confidence TEXT,
  email_sources_json TEXT,
  email_reason TEXT,
  email_evidence_json TEXT,
  email_provider_votes_json TEXT,
  email_verification_provider TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cost_ledger (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  step TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  search_queries INTEGER DEFAULT 0,
  cost_usd REAL NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shards_run ON shards(run_id);
CREATE INDEX IF NOT EXISTS idx_companies_run ON companies(run_id);
CREATE INDEX IF NOT EXISTS idx_companies_domain ON companies(run_id, domain);
CREATE INDEX IF NOT EXISTS idx_people_run ON people(run_id);
CREATE INDEX IF NOT EXISTS idx_people_run_verified ON people(run_id, verified);
CREATE INDEX IF NOT EXISTS idx_people_company ON people(company_id);
CREATE INDEX IF NOT EXISTS idx_cost_run ON cost_ledger(run_id);
`;

interface RunRow {
  id: string;
  prompt: string;
  plan_json: string | null;
  target_count: number;
  shard_count: number;
  status: string;
  error: string | null;
  total_cost_usd: number;
  created_at: number;
  finished_at: number | null;
}

interface ShardRow {
  id: string;
  run_id: string;
  idx: number;
  lens: string;
  status: string;
  companies_returned: number;
  duration_ms: number | null;
  created_at: number;
}

interface CompanyRow {
  id: string;
  run_id: string;
  name: string;
  domain: string | null;
  headcount_estimate: number | null;
  why_fit: string | null;
  sources_json: string | null;
  domain_verified: number;
  domain_verify_status: number | null;
  status: string;
  created_at: number;
}

interface PersonRow {
  id: string;
  run_id: string;
  company_id: string;
  first_name: string | null;
  last_name: string | null;
  title: string | null;
  linkedin_url: string | null;
  linkedin_url_alt: string | null;
  location: string | null;
  linkedin_activity: string | null;
  research_json: string | null;
  confidence: string | null;
  cross_verified: number;
  cross_verify_outcome: string | null;
  audit_trust: number | null;
  audit_verdict: string | null;
  audit_red_flags_json: string | null;
  verified: number;
  fit_score: number | null;
  fit_reason: string | null;
  email: string | null;
  email_candidate: string | null;
  email_status: string | null;
  email_confidence: string | null;
  email_sources_json: string | null;
  email_reason: string | null;
  email_evidence_json: string | null;
  email_provider_votes_json: string | null;
  email_verification_provider: string | null;
  created_at: number;
}

interface CostRow {
  id: string;
  run_id: string;
  step: string;
  provider: string;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  search_queries: number | null;
  cost_usd: number;
  created_at: number;
}

function rowToRun(r: RunRow): Run {
  return {
    id: r.id,
    prompt: r.prompt,
    planJson: r.plan_json,
    targetCount: r.target_count,
    shardCount: r.shard_count,
    status: r.status as RunStatus,
    error: r.error,
    totalCostUsd: r.total_cost_usd,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
  };
}

function rowToShard(r: ShardRow): Shard {
  return {
    id: r.id,
    runId: r.run_id,
    idx: r.idx,
    lens: r.lens,
    status: r.status as ShardStatus,
    companiesReturned: r.companies_returned,
    durationMs: r.duration_ms,
    createdAt: r.created_at,
  };
}

function rowToCompany(r: CompanyRow): Company {
  return {
    id: r.id,
    runId: r.run_id,
    name: r.name,
    domain: r.domain,
    headcountEstimate: r.headcount_estimate,
    whyFit: r.why_fit,
    sourcesJson: r.sources_json,
    domainVerified: r.domain_verified === 1,
    domainVerifyStatus: r.domain_verify_status,
    status: r.status as CompanyStatus,
    createdAt: r.created_at,
  };
}

function rowToPerson(r: PersonRow): Person {
  return {
    id: r.id,
    runId: r.run_id,
    companyId: r.company_id,
    firstName: r.first_name,
    lastName: r.last_name,
    title: r.title,
    linkedinUrl: r.linkedin_url,
    linkedinUrlAlt: r.linkedin_url_alt,
    location: r.location,
    linkedinActivity: r.linkedin_activity as LinkedInActivity,
    researchJson: r.research_json,
    confidence: r.confidence as Confidence | null,
    crossVerified: r.cross_verified === 1,
    crossVerifyOutcome: r.cross_verify_outcome as CrossVerifyOutcome | null,
    auditTrust: r.audit_trust,
    auditVerdict: r.audit_verdict as AuditVerdictKind | null,
    auditRedFlagsJson: r.audit_red_flags_json,
    verified: r.verified === 1,
    fitScore: r.fit_score,
    fitReason: r.fit_reason,
    email: r.email,
    emailCandidate: r.email_candidate,
    emailStatus: (r.email_status ?? "unknown") as Person["emailStatus"],
    emailConfidence: r.email_confidence as Confidence | null,
    emailSourcesJson: r.email_sources_json,
    emailReason: r.email_reason,
    emailEvidenceJson: r.email_evidence_json,
    emailProviderVotesJson: r.email_provider_votes_json,
    emailVerificationProvider: r.email_verification_provider as Person["emailVerificationProvider"],
    createdAt: r.created_at,
  };
}

function rowToCost(r: CostRow): CostEvent {
  return {
    id: r.id,
    runId: r.run_id,
    step: r.step as CostStep,
    provider: r.provider as CostProvider,
    model: r.model,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    searchQueries: r.search_queries ?? 0,
    costUsd: r.cost_usd,
    createdAt: r.created_at,
  };
}

export class OrigamiDb {
  private readonly insertRun: Database.Statement;
  private readonly updateRunStatus: Database.Statement;
  private readonly updateRunPlan: Database.Statement;
  private readonly addRunCost: Database.Statement;
  private readonly getRun: Database.Statement;
  private readonly listRuns: Database.Statement;
  private readonly insertShard: Database.Statement;
  private readonly updateShard: Database.Statement;
  private readonly listShards: Database.Statement;
  private readonly insertCompany: Database.Statement;
  private readonly updateCompanyStatus: Database.Statement;
  private readonly setCompanyDomainCheck: Database.Statement;
  private readonly listCompaniesByRun: Database.Statement;
  private readonly insertPerson: Database.Statement;
  private readonly updatePersonCrossVerify: Database.Statement;
  private readonly updatePersonAudit: Database.Statement;
  private readonly updatePersonScore: Database.Statement;
  private readonly updatePersonEmail: Database.Statement;
  private readonly updatePersonEmailDiscovery: Database.Statement;
  private readonly listPeopleByRun: Database.Statement;
  private readonly listVerifiedPeopleByRun: Database.Statement;
  private readonly insertCost: Database.Statement;
  private readonly listCostByRun: Database.Statement;

  constructor(private db: Database.Database) {
    this.insertRun = db.prepare(
      `INSERT INTO runs (id, prompt, plan_json, target_count, shard_count, status, error, total_cost_usd, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.updateRunStatus = db.prepare(
      `UPDATE runs SET status = ?, error = ?, finished_at = ? WHERE id = ?`,
    );
    this.updateRunPlan = db.prepare(
      `UPDATE runs SET plan_json = ? WHERE id = ?`,
    );
    this.addRunCost = db.prepare(
      `UPDATE runs SET total_cost_usd = total_cost_usd + ? WHERE id = ?`,
    );
    this.getRun = db.prepare(`SELECT * FROM runs WHERE id = ?`);
    this.listRuns = db.prepare(`SELECT * FROM runs ORDER BY created_at DESC LIMIT ?`);

    this.insertShard = db.prepare(
      `INSERT INTO shards (id, run_id, idx, lens, status, companies_returned, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.updateShard = db.prepare(
      `UPDATE shards SET status = ?, companies_returned = ?, duration_ms = ? WHERE id = ?`,
    );
    this.listShards = db.prepare(`SELECT * FROM shards WHERE run_id = ? ORDER BY idx`);

    this.insertCompany = db.prepare(
      `INSERT INTO companies (id, run_id, name, domain, headcount_estimate, why_fit, sources_json, domain_verified, domain_verify_status, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
    );
    this.updateCompanyStatus = db.prepare(
      `UPDATE companies SET status = ? WHERE id = ?`,
    );
    this.setCompanyDomainCheck = db.prepare(
      `UPDATE companies SET domain_verified = ?, domain_verify_status = ? WHERE id = ?`,
    );
    this.listCompaniesByRun = db.prepare(
      `SELECT * FROM companies WHERE run_id = ? ORDER BY created_at`,
    );

    this.insertPerson = db.prepare(
      `INSERT INTO people (id, run_id, company_id, first_name, last_name, title, linkedin_url, linkedin_url_alt, location, linkedin_activity, research_json, confidence, cross_verified, cross_verify_outcome, audit_trust, audit_verdict, audit_red_flags_json, verified, fit_score, fit_reason, email, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, ?)`,
    );
    this.updatePersonCrossVerify = db.prepare(
      `UPDATE people SET cross_verified = ?, cross_verify_outcome = ?, linkedin_url_alt = ?, linkedin_url = COALESCE(?, linkedin_url) WHERE id = ?`,
    );
    this.updatePersonAudit = db.prepare(
      `UPDATE people SET audit_trust = ?, audit_verdict = ?, audit_red_flags_json = ?, verified = ? WHERE id = ?`,
    );
    this.updatePersonScore = db.prepare(
      `UPDATE people SET fit_score = ?, fit_reason = ? WHERE id = ?`,
    );
    this.updatePersonEmail = db.prepare(
      `UPDATE people SET email = ? WHERE id = ?`,
    );
    this.updatePersonEmailDiscovery = db.prepare(
      `UPDATE people SET email = ?, email_candidate = ?, email_status = ?, email_confidence = ?, email_sources_json = ?, email_reason = ?, email_evidence_json = ?, email_provider_votes_json = ?, email_verification_provider = ? WHERE id = ?`,
    );
    this.listPeopleByRun = db.prepare(
      `SELECT * FROM people WHERE run_id = ? ORDER BY verified DESC, fit_score DESC, created_at`,
    );
    this.listVerifiedPeopleByRun = db.prepare(
      `SELECT * FROM people WHERE run_id = ? AND verified = 1 ORDER BY fit_score DESC, created_at`,
    );

    this.insertCost = db.prepare(
      `INSERT INTO cost_ledger (id, run_id, step, provider, model, input_tokens, output_tokens, search_queries, cost_usd, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.listCostByRun = db.prepare(
      `SELECT * FROM cost_ledger WHERE run_id = ? ORDER BY created_at`,
    );

    // A2.10: Transaction for atomic cost insert + run total update.
    this.recordCostTx = db.transaction((c: {
      id: string; runId: string; step: CostStep; provider: CostProvider;
      model: string | null; inputTokens: number | null; outputTokens: number | null;
      searchQueries: number; costUsd: number; now: number;
    }) => {
      this.insertCost.run(
        c.id, c.runId, c.step, c.provider, c.model, c.inputTokens, c.outputTokens,
        c.searchQueries, c.costUsd, c.now,
      );
      this.addRunCost.run(c.costUsd, c.runId);
    });
  }

  // ─── Runs ──────────────────────────────────────────────────────────
  createRun(args: {
    id: string;
    prompt: string;
    targetCount: number;
    shardCount: number;
    now?: number;
  }): Run {
    const now = args.now ?? Date.now();
    this.insertRun.run(
      args.id,
      args.prompt,
      null,
      args.targetCount,
      args.shardCount,
      "pending",
      null,
      0,
      now,
      null,
    );
    return this.getRunById(args.id)!;
  }
  setRunPlan(runId: string, planJson: string): void {
    this.updateRunPlan.run(planJson, runId);
  }
  setRunStatus(runId: string, status: RunStatus, error: string | null = null, finishedAt: number | null = null): void {
    this.updateRunStatus.run(status, error, finishedAt, runId);
  }
  addRunCostUsd(runId: string, deltaUsd: number): void {
    this.addRunCost.run(deltaUsd, runId);
  }
  getRunById(id: string): Run | null {
    const row = this.getRun.get(id) as RunRow | undefined;
    return row ? rowToRun(row) : null;
  }
  listRecentRuns(limit = 50): Run[] {
    const rows = this.listRuns.all(limit) as RunRow[];
    return rows.map(rowToRun);
  }

  // ─── Shards ────────────────────────────────────────────────────────
  insertShardRow(s: { id: string; runId: string; idx: number; lens: string; now?: number }): void {
    const now = s.now ?? Date.now();
    this.insertShard.run(s.id, s.runId, s.idx, s.lens, "pending", 0, null, now);
  }
  setShardOutcome(id: string, status: ShardStatus, companiesReturned: number, durationMs: number): void {
    this.updateShard.run(status, companiesReturned, durationMs, id);
  }
  listShardsByRun(runId: string): Shard[] {
    const rows = this.listShards.all(runId) as ShardRow[];
    return rows.map(rowToShard);
  }

  // ─── Companies ─────────────────────────────────────────────────────
  insertCompanyRow(c: {
    id: string; runId: string; name: string; domain: string | null;
    headcountEstimate: number | null; whyFit: string; sources: string[];
    status: CompanyStatus; now?: number;
  }): void {
    const now = c.now ?? Date.now();
    this.insertCompany.run(
      c.id, c.runId, c.name, c.domain,
      c.headcountEstimate, c.whyFit, JSON.stringify(c.sources),
      c.status, now,
    );
  }
  setCompanyStatus(id: string, status: CompanyStatus): void {
    this.updateCompanyStatus.run(status, id);
  }
  setCompanyDomainHeadCheck(id: string, ok: boolean, status: number | null): void {
    this.setCompanyDomainCheck.run(ok ? 1 : 0, status, id);
  }
  listCompanies(runId: string): Company[] {
    const rows = this.listCompaniesByRun.all(runId) as CompanyRow[];
    return rows.map(rowToCompany);
  }

  // ─── People ────────────────────────────────────────────────────────
  insertPersonRow(p: {
    id: string; runId: string; companyId: string;
    firstName: string | null; lastName: string | null; title: string | null;
    linkedinUrl: string | null; location: string | null;
    linkedinActivity: LinkedInActivity; researchJson: string | null;
    confidence: Confidence | null; now?: number;
  }): void {
    const now = p.now ?? Date.now();
    this.insertPerson.run(
      p.id, p.runId, p.companyId, p.firstName, p.lastName, p.title,
      p.linkedinUrl, p.location, p.linkedinActivity,
      p.researchJson, p.confidence,
      now,
    );
  }
  setPersonCrossVerify(id: string, outcome: CrossVerifyOutcome, alt: string | null, replacementUrl: string | null): void {
    const verified = outcome === "match" ? 1 : 0;
    this.updatePersonCrossVerify.run(verified, outcome, alt, replacementUrl, id);
  }
  setPersonAudit(id: string, trust: number, verdict: AuditVerdictKind, redFlags: string[], verifiedFinal: boolean): void {
    this.updatePersonAudit.run(trust, verdict, JSON.stringify(redFlags), verifiedFinal ? 1 : 0, id);
  }
  setPersonScore(id: string, fitScore: number, fitReason: string): void {
    this.updatePersonScore.run(fitScore, fitReason, id);
  }
  setPersonEmail(id: string, email: string | null): void {
    this.updatePersonEmail.run(email, id);
  }
  setPersonEmailDiscovery(id: string, result: {
    email: string | null;
    emailCandidate: string | null;
    emailStatus: Person["emailStatus"];
    emailConfidence: Confidence | null;
    emailSources: string[];
    emailReason: string | null;
    emailEvidence?: EmailEvidence[];
    emailProviderVotes?: EmailProviderVote[];
    emailVerificationProvider?: Person["emailVerificationProvider"];
  }): void {
    this.updatePersonEmailDiscovery.run(
      result.email,
      result.emailCandidate,
      result.emailStatus,
      result.emailConfidence,
      JSON.stringify(result.emailSources),
      result.emailReason,
      JSON.stringify(result.emailEvidence ?? []),
      JSON.stringify(result.emailProviderVotes ?? []),
      result.emailVerificationProvider ?? null,
      id,
    );
  }
  listPeople(runId: string): Person[] {
    const rows = this.listPeopleByRun.all(runId) as PersonRow[];
    return rows.map(rowToPerson);
  }
  listVerifiedPeople(runId: string): Person[] {
    const rows = this.listVerifiedPeopleByRun.all(runId) as PersonRow[];
    return rows.map(rowToPerson);
  }

  // ─── Cost ──────────────────────────────────────────────────────────
  private recordCostTx: Database.Transaction<(c: {
    id: string; runId: string; step: CostStep; provider: CostProvider;
    model: string | null; inputTokens: number | null; outputTokens: number | null;
    searchQueries: number; costUsd: number; now: number;
  }) => void>;

  recordCost(c: {
    id: string; runId: string; step: CostStep; provider: CostProvider;
    model: string | null; inputTokens: number | null; outputTokens: number | null;
    searchQueries: number; costUsd: number; now?: number;
  }): void {
    const now = c.now ?? Date.now();
    // A2.10: Wrap insert + total update in a transaction for atomicity.
    this.recordCostTx({ ...c, now });
  }
  listCosts(runId: string): CostEvent[] {
    const rows = this.listCostByRun.all(runId) as CostRow[];
    return rows.map(rowToCost);
  }

  listTables(): string[] {
    const rows = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[];
    return rows.map((r) => r.name);
  }

  close(): void {
    this.db.close();
  }
}

let _cached: OrigamiDb | null = null;
let _cachedPath: string | null = null;

export function openOrigamiDb(path: string): OrigamiDb {
  if (_cached && _cachedPath === path) return _cached;
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  migratePeopleEmailDiscovery(db);
  const wrapped = new OrigamiDb(db);
  _cached = wrapped;
  _cachedPath = path;
  return wrapped;
}

function migratePeopleEmailDiscovery(db: Database.Database): void {
  const columns = db.prepare("PRAGMA table_info(people)").all() as { name: string }[];
  const names = new Set(columns.map((c) => c.name));
  const addColumn = (name: string, sql: string) => {
    if (!names.has(name)) db.exec(`ALTER TABLE people ADD COLUMN ${sql}`);
  };
  addColumn("email_candidate", "email_candidate TEXT");
  addColumn("email_status", "email_status TEXT NOT NULL DEFAULT 'unknown'");
  addColumn("email_confidence", "email_confidence TEXT");
  addColumn("email_sources_json", "email_sources_json TEXT");
  addColumn("email_reason", "email_reason TEXT");
  addColumn("email_evidence_json", "email_evidence_json TEXT");
  addColumn("email_provider_votes_json", "email_provider_votes_json TEXT");
  addColumn("email_verification_provider", "email_verification_provider TEXT");
  // BUG_AUDIT #133 (P3): pre-fix this migration moved every existing
  // `people.email` to `email_candidate` AND set `email = NULL`. That
  // silently downgraded already-verified emails to "candidate" status
  // and removed them from anywhere that read `people.email` directly
  // (CSV exports, downstream joins). Preserve the existing email as
  // VERIFIED unless we have explicit evidence to the contrary —
  // populate `email_candidate` for forensic continuity but leave
  // `email` intact and mark `email_status='verified'` so the new
  // evidence pipeline treats these rows as ground truth.
  db.exec(`
    UPDATE people
    SET email_candidate = email,
        email_status = 'verified',
        email_reason = COALESCE(email_reason, 'preserved verified email during evidence-only migration')
    WHERE email IS NOT NULL
      AND email != ''
      AND (email_status IS NULL OR email_status = 'unknown')
      AND (email_candidate IS NULL OR email_candidate = '')
  `);
}

/** Test-only: discard the singleton so a new path resolves cleanly. */
export function __resetOrigamiDbForTests(): void {
  if (_cached) {
    try { _cached.close(); } catch { /* ignore */ }
  }
  _cached = null;
  _cachedPath = null;
}
