// Shared domain types for the in-house Origami lead-gen pipeline.
// See plan: ~/.claude/plans/no-look-up-orgami-reactive-widget.md

export type RunStatus = "pending" | "running" | "done" | "error";
export type ShardStatus = "pending" | "running" | "done" | "error";
export type CompanyStatus =
  | "pending"
  | "searching"
  | "done"
  | "no_person"
  | "dropped";
export type Confidence = "high" | "medium" | "low";
export type EmailStatus = "verified" | "candidate" | "unknown" | "error" | "legacy";
export type EmailEvidenceKind = "source" | "verifier" | "finder" | "model_vote" | "candidate";
export type EmailEvidenceProviderId =
  | "perplexity"
  | "hunter"
  | "brave"
  | "google"
  | "gemini"
  | "claude"
  | "openai"
  | "generated";
export type EmailVerificationStatus = "valid" | "accept_all" | "invalid" | "risky" | "unknown";
export type CrossVerifyOutcome =
  | "match"
  | "conflict"
  | "missing"
  | "skipped";
export type AuditVerdictKind = "verified" | "unverified";

/** Origami's recency buckets for LinkedIn activity (kept identical for CSV interop). */
export type LinkedInActivity =
  | "Active — last 30 days"
  | "Active — 1–3 months ago"
  | "Active — 3–6 months ago"
  | "Quiet — 6+ months ago"
  | "No activity found"
  | null;

export interface Run {
  id: string;
  prompt: string;
  planJson: string | null;
  targetCount: number;
  shardCount: number;
  status: RunStatus;
  error: string | null;
  totalCostUsd: number;
  createdAt: number;
  finishedAt: number | null;
}

export interface Shard {
  id: string;
  runId: string;
  idx: number;
  lens: string;
  status: ShardStatus;
  companiesReturned: number;
  durationMs: number | null;
  createdAt: number;
}

export interface Company {
  id: string;
  runId: string;
  name: string;
  domain: string | null;
  headcountEstimate: number | null;
  whyFit: string | null;
  sourcesJson: string | null;
  domainVerified: boolean;
  domainVerifyStatus: number | null;
  status: CompanyStatus;
  createdAt: number;
}

export interface ResearchBullet {
  text: string;
  sourceUrl: string;
}

export interface Person {
  id: string;
  runId: string;
  companyId: string;
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  linkedinUrl: string | null;
  linkedinUrlAlt: string | null;
  location: string | null;
  linkedinActivity: LinkedInActivity;
  researchJson: string | null; // serialized {bullets, sources}
  confidence: Confidence | null;
  crossVerified: boolean;
  crossVerifyOutcome: CrossVerifyOutcome | null;
  auditTrust: number | null;
  auditVerdict: AuditVerdictKind | null;
  auditRedFlagsJson: string | null;
  verified: boolean;
  fitScore: number | null;
  fitReason: string | null;
  /** Source-backed verified email only. Candidate guesses live in emailCandidate. */
  email: string | null;
  emailCandidate: string | null;
  emailStatus: EmailStatus;
  emailConfidence: Confidence | null;
  emailSourcesJson: string | null;
  emailReason: string | null;
  emailEvidenceJson: string | null;
  emailProviderVotesJson: string | null;
  emailVerificationProvider: EmailEvidenceProviderId | null;
  createdAt: number;
}

export type CostStep =
  | "plan"
  | "company_discovery"
  | "person_discovery"
  | "email_discovery"
  | "cross_verify"
  | "domain_head"
  | "audit"
  | "fit_scoring";

export type CostProvider =
  | "perplexity_sonar_pro"
  | "perplexity_sonar_deep"
  | "hunter"
  | "brave_search"
  | "google_search"
  | "gemini"
  | "claude"
  | "openai"
  | "bedrock_haiku"
  | "bedrock_sonnet"
  | "http_head";

export interface CostEvent {
  id: string;
  runId: string;
  step: CostStep;
  provider: CostProvider;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  searchQueries: number;
  costUsd: number;
  createdAt: number;
}

export interface AuditVerdict {
  trust: number; // 0..100
  verdict: AuditVerdictKind;
  redFlags: string[];
}

export interface CrossVerification {
  outcome: CrossVerifyOutcome;
  primaryUrl: string | null;
  secondaryUrl: string | null;
}

// ─────────────────────────────────────────────────────────────────────────
// Discovery payloads (raw shape we expect back from Perplexity).
// `validate.parsePerplexityJsonOrThrow` is the gate for these.

export interface PlanShardOut {
  roleTargets: string[];
  signals: string[];
  targetCount: number;
  shards: Array<{ lens: string; query: string; rationale?: string }>;
}

export interface CompanyDiscoveryOut {
  companies: Array<{
    name: string;
    domain: string | null;
    headcountEstimate: number | null;
    whyFit: string;
    sources: string[]; // ≥2 URLs required at parse time
  }>;
}

export interface PersonDiscoveryOut {
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  linkedinUrl: string | null;
  location: string | null;
  linkedinActivity: LinkedInActivity;
  researchBullets: ResearchBullet[];
  confidence: Confidence;
}

export interface CrossVerifyOut {
  firstName: string | null;
  lastName: string | null;
  linkedinUrl: string | null;
}

export interface EmailDiscoveryOut {
  email: string | null;
  confidence: Confidence;
  sources: string[];
  reason: string;
}

export interface EmailEvidence {
  email: string | null;
  kind: EmailEvidenceKind;
  provider: EmailEvidenceProviderId;
  confidence: Confidence;
  sources: string[];
  verificationStatus: EmailVerificationStatus;
  score: number | null;
  reason: string;
  raw: unknown;
}

export interface EmailProviderVote {
  provider: EmailEvidenceProviderId;
  email: string | null;
  status: EmailStatus;
  score: number | null;
  reason: string;
}

export interface EmailLookupResult extends EmailDiscoveryOut {
  emailCandidate: string | null;
  emailStatus: EmailStatus;
  evidence?: EmailEvidence[];
  providerVotes?: EmailProviderVote[];
  verificationProvider?: EmailEvidenceProviderId | null;
}

// ─────────────────────────────────────────────────────────────────────────
// SSE event taxonomy. The agent yields these; the route forwards as
// `data: ${JSON}\n\n` SSE frames; ResultsTable parses them.

export type OrigamiEvent =
  | { type: "plan"; runId: string; plan: PlanShardOut }
  | { type: "shard_started"; runId: string; shardId: string; idx: number; lens: string }
  | { type: "shard_done"; runId: string; shardId: string; companiesReturned: number; durationMs: number }
  | { type: "company_found"; runId: string; company: Company }
  | { type: "person_found"; runId: string; person: Person }
  | {
      type: "person_email_found";
      runId: string;
      personId: string;
      email: string | null;
      emailCandidate?: string | null;
      emailStatus?: EmailStatus;
      emailConfidence?: Confidence | null;
      emailSources?: string[];
      emailReason?: string | null;
      emailEvidence?: EmailEvidence[];
      emailProviderVotes?: EmailProviderVote[];
      emailVerificationProvider?: EmailEvidenceProviderId | null;
    }
  | { type: "person_cross_verified"; runId: string; personId: string; outcome: CrossVerifyOutcome; verifiedUrl: string | null }
  | { type: "person_audited"; runId: string; personId: string; verdict: AuditVerdict; verified: boolean }
  | { type: "person_scored"; runId: string; personId: string; fitScore: number; fitReason: string }
  | { type: "cost_update"; runId: string; totalCostUsd: number; lastEvent: CostEvent }
  | { type: "done"; runId: string; verifiedCount: number; quarantinedCount: number; totalCostUsd: number; durationMs: number }
  | { type: "error"; runId: string; message: string };

// ─────────────────────────────────────────────────────────────────────────
// Pricing table (May 2026, Perplexity public docs).
// Reproduced here so cost.ts stays a pure function.

export interface PerplexityPriceRow {
  model: string;
  inputUsdPerM: number;
  outputUsdPerM: number;
  /** $ per 1k requests; varies by `search_context_size` (low/medium/high). */
  requestUsdPer1k: { low: number; medium: number; high: number };
  /** $ per 1k search queries (Deep Research only). */
  searchUsdPer1k?: number;
  /** $ per 1k reasoning tokens (Deep Research only). */
  reasoningUsdPerM?: number;
}

export type SearchContext = "low" | "medium" | "high";
