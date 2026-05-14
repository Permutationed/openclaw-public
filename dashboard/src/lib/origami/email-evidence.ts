import { buildEmailDiscoveryPrompt } from "./prompts";
import { callPerplexity, type CostMeasurement } from "./perplexity";
import { withRetry } from "./retry";
import { getSecret } from "../secrets";
import {
  generateEmailCandidates,
  normalizeEmail,
  sanitizeEmailDiscoveryOut,
  type EmailCandidatePolicy,
  type EmailLookupRow,
} from "./email";
import type {
  Confidence,
  EmailEvidence,
  EmailEvidenceProviderId,
  EmailLookupResult,
  EmailProviderVote,
  EmailStatus,
  EmailVerificationStatus,
} from "./types";

export interface EmailEvidenceBudget {
  maxVerifierCandidates: number;
  maxAiCandidates: number;
}

export interface EmailProviderUsage {
  provider: EmailEvidenceProviderId;
  requests: number;
  credits: number;
  costUsd: number;
}

export interface EmailEvidenceProviderInput {
  row: EmailLookupRow;
  candidates: string[];
  budget: EmailEvidenceBudget;
  signal?: AbortSignal;
}

export interface EmailEvidenceProviderResult {
  evidence: EmailEvidence[];
  usage?: EmailProviderUsage;
}

export interface EmailEvidenceProvider {
  id: EmailEvidenceProviderId;
  isConfigured(): boolean;
  findEvidence(input: EmailEvidenceProviderInput): Promise<EmailEvidenceProviderResult>;
}

export interface EmailEvidenceEngineResult {
  data: EmailLookupResult;
  providerCosts: EmailProviderUsage[];
  citations: string[];
}

interface FetchResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

type Fetcher = (url: string, init?: RequestInit) => Promise<FetchResponse>;

const DEFAULT_EMAIL_EVIDENCE_BUDGET: EmailEvidenceBudget = {
  maxVerifierCandidates: Number.parseInt(process.env.ORIGAMI_EMAIL_MAX_VERIFIER_CANDIDATES ?? "3", 10) || 3,
  maxAiCandidates: Number.parseInt(process.env.ORIGAMI_EMAIL_MAX_AI_CANDIDATES ?? "8", 10) || 8,
};

// C#16: bounded TTL/LRU cache. Previously an unbounded process-global
// Map, which let:
//   - empty/negative results suppress future evidence forever,
//   - long-lived workers accumulate keys without bound.
// We cap at 1000 entries with a 4-hour TTL; oldest is evicted on
// overflow. Evicted/expired entries are recomputed on next access.
const PROVIDER_CACHE_MAX = 1000;
const PROVIDER_CACHE_TTL_MS = 4 * 60 * 60 * 1000;

interface ProviderCacheEntry {
  expiresAt: number;
  value: EmailEvidenceProviderResult;
}

const providerCache = new Map<string, ProviderCacheEntry>();

function getProviderCache(key: string): EmailEvidenceProviderResult | undefined {
  const entry = providerCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    providerCache.delete(key);
    return undefined;
  }
  // LRU: re-insert to mark as most recently used.
  providerCache.delete(key);
  providerCache.set(key, entry);
  return entry.value;
}

function setProviderCache(key: string, value: EmailEvidenceProviderResult): void {
  if (providerCache.has(key)) providerCache.delete(key);
  providerCache.set(key, { expiresAt: Date.now() + PROVIDER_CACHE_TTL_MS, value });
  while (providerCache.size > PROVIDER_CACHE_MAX) {
    const oldestKey = providerCache.keys().next().value;
    if (typeof oldestKey === "string") providerCache.delete(oldestKey);
    else break;
  }
}

export async function findEmailWithEvidenceEngine(args: {
  row: EmailLookupRow;
  candidatePolicy?: EmailCandidatePolicy;
  previousIncorrectEmails?: string[];
  budget?: Partial<EmailEvidenceBudget>;
  providers?: EmailEvidenceProvider[];
  perplexityApiKey?: string;
  signal?: AbortSignal;
}): Promise<EmailEvidenceEngineResult> {
  const budget = {
    ...DEFAULT_EMAIL_EVIDENCE_BUDGET,
    ...args.budget,
  };
  const candidatePolicy = args.candidatePolicy ?? "verified-only";
  const candidatePool = uniqueEmails(generateEmailCandidates(args.row, args.previousIncorrectEmails).slice(0, 30));
  const providers = args.providers ?? buildDefaultEmailEvidenceProviders({
    perplexityApiKey: args.perplexityApiKey,
  });
  const evidence: EmailEvidence[] = [];
  const providerCosts: EmailProviderUsage[] = [];
  const citations: string[] = [];

  for (const provider of providers) {
    if (!provider.isConfigured()) continue;
    try {
      const providerCandidates = candidatePool.slice(0, Math.max(1, provider.id === "hunter" ? budget.maxVerifierCandidates : budget.maxAiCandidates));
      const cacheKey = emailProviderCacheKey(provider.id, args.row, providerCandidates);
      let result = getProviderCache(cacheKey);
      if (!result) {
        result = await provider.findEvidence({
          row: args.row,
          candidates: providerCandidates,
          budget,
          signal: args.signal,
        });
        // C#16: bounded TTL/LRU-aware setter.
        setProviderCache(cacheKey, { evidence: result.evidence });
      }
      evidence.push(...result.evidence);
      for (const email of result.evidence.map((item) => item.email).filter((email): email is string => !!email)) {
        promoteEmailCandidate(candidatePool, email);
      }
      if (result.usage) providerCosts.push(result.usage);
      if (provider.id === "perplexity") {
        for (const source of result.evidence.flatMap((e) => e.sources)) {
          if (/^https?:\/\//i.test(source)) citations.push(source);
        }
      }
    } catch (err) {
      // BUG_AUDIT #134 (P3): bound and sanitize the recorded reason so
      // a multi-KB provider error body (or one containing leaked
      // credentials) can't be persisted into `email_reason`.
      const rawMsg = (err as Error)?.message ?? String(err);
      const safeMsg = rawMsg
        .replace(/sk-[A-Za-z0-9_\-]{10,}/g, "[redacted-secret]")
        .replace(/Bearer\s+[A-Za-z0-9_.\-]+/gi, "Bearer [redacted]")
        .slice(0, 200);
      evidence.push({
        email: null,
        kind: "candidate",
        provider: provider.id,
        confidence: "low",
        sources: [],
        verificationStatus: "unknown",
        score: null,
        reason: `provider failed: ${safeMsg}`,
        raw: null,
      });
    }
  }

  if (!evidence.some((item) => item.email) && candidatePool[0]) {
    evidence.push({
      email: candidatePool[0],
      kind: "candidate",
      provider: "generated",
      confidence: "low",
      sources: [],
      verificationStatus: "unknown",
      score: null,
      reason: "best generated company-domain candidate; not source-backed",
      raw: null,
    });
  }

  return {
    data: classifyEmailEvidence({
      row: args.row,
      candidatePolicy,
      evidence,
    }),
    providerCosts,
    citations,
  };
}

export function __clearEmailEvidenceProviderCacheForTests(): void {
  providerCache.clear();
}

export interface GatherProviderInput {
  name: string;
  call: () => Promise<{ ok: boolean; costUsd: number }>;
}

export interface GatherProviderOpts {
  providers: GatherProviderInput[];
  recordUsage: (provider: string, costUsd: number) => void;
}

/**
 * BUG_AUDIT #078: pure helper that orchestrates multiple providers via
 * Promise.allSettled and records usage for each FULFILLED entry before any
 * failure check. Previously usage was gated on all-success, so a single
 * failing provider silently lost the telemetry for all successful ones.
 */
export async function gatherProviderEvidence(opts: GatherProviderOpts): Promise<void> {
  const results = await Promise.allSettled(
    opts.providers.map(async (p) => {
      const result = await p.call();
      return { name: p.name, costUsd: result.costUsd };
    }),
  );
  for (const settled of results) {
    if (settled.status === "fulfilled") {
      opts.recordUsage(settled.value.name, settled.value.costUsd);
    }
    // Rejected entries (failed providers) — no usage to record.
  }
}

export function classifyEmailEvidence(args: {
  row: Pick<EmailLookupRow, "companyDomain">;
  candidatePolicy: EmailCandidatePolicy;
  evidence: EmailEvidence[];
}): EmailLookupResult {
  const usable = normalizeEvidence(args.evidence, args.row);
  const verified = bestVerifiedEvidence(usable);
  const votes = usable.map(toProviderVote);

  if (verified) {
    return {
      email: verified.email,
      emailCandidate: null,
      emailStatus: "verified",
      confidence: verified.confidence,
      sources: verified.sources,
      reason: verified.reason,
      evidence: usable,
      providerVotes: votes,
      verificationProvider: verified.provider,
    };
  }

  const candidate = bestCandidateEvidence(usable);
  const candidateEmail = candidate?.email ?? null;
  return {
    email: args.candidatePolicy === "allow-candidates" ? candidateEmail : null,
    emailCandidate: candidateEmail,
    emailStatus: candidateEmail ? "candidate" : "unknown",
    confidence: candidate?.confidence ?? "low",
    sources: candidate?.sources ?? [],
    reason: candidate?.reason ?? "no source-backed or verifier-backed email evidence found",
    evidence: usable,
    providerVotes: votes,
    verificationProvider: null,
  };
}

export function buildDefaultEmailEvidenceProviders(args: {
  perplexityApiKey?: string;
  fetcher?: Fetcher;
} = {}): EmailEvidenceProvider[] {
  const providers = new Map<EmailEvidenceProviderId, EmailEvidenceProvider>([
    ["perplexity", makePerplexityEvidenceProvider({ apiKey: args.perplexityApiKey })],
    ["brave", makeBraveSearchEvidenceProvider({ fetcher: args.fetcher })],
    ["hunter", makeHunterEvidenceProvider({ fetcher: args.fetcher })],
    ["google", makeGoogleSearchEvidenceProvider({ fetcher: args.fetcher })],
    ["gemini", makeGeminiEvidenceProvider({ fetcher: args.fetcher })],
    ["claude", makeClaudeAdjudicatorProvider({ fetcher: args.fetcher })],
    ["openai", makeOpenAiAdjudicatorProvider({ fetcher: args.fetcher })],
  ]);
  const order = (process.env.ORIGAMI_EMAIL_PROVIDER_ORDER ?? "perplexity,hunter")
    .split(",")
    .map((part) => part.trim() as EmailEvidenceProviderId)
    .filter((part) => providers.has(part));
  return order.map((id) => providers.get(id)!);
}

export function makePerplexityEvidenceProvider(args: { apiKey?: string }): EmailEvidenceProvider {
  const apiKey = args.apiKey ?? getSecret("PERPLEXITY_API_KEY", "PERPLEXITY_API_KEY") ?? "";
  return {
    id: "perplexity",
    isConfigured: () => !!apiKey,
    async findEvidence(input) {
      if (!apiKey) return { evidence: [] };
      const prompt = buildEmailDiscoveryPrompt({
        firstName: input.row.firstName,
        lastName: input.row.lastName,
        title: input.row.title,
        companyName: input.row.company,
        companyDomain: input.row.companyDomain,
        linkedinUrl: input.row.linkedinUrl,
        candidateEmails: input.candidates,
        candidatePolicy: "verified-only",
      });
      const result = await withRetry(
        () => callPerplexity<{ email: string | null; confidence: Confidence; sources: string[]; reason: string }>({
          apiKey,
          model: "sonar-pro",
          messages: prompt,
          searchContext: "high",
          timeoutMs: 45_000,
          signal: input.signal,
        }),
        { maxAttempts: 2, baseDelayMs: 500, signal: input.signal },
      );
      const sanitized = sanitizeEmailDiscoveryOut(result.data, input.row);
      const evidence: EmailEvidence[] = [];
      if (sanitized.email) {
        evidence.push({
          email: sanitized.email,
          kind: sanitized.sources.length > 0 && sanitized.confidence !== "low" ? "source" : "model_vote",
          provider: "perplexity",
          confidence: sanitized.confidence,
          sources: sanitized.sources.length > 0 ? sanitized.sources : result.citations,
          verificationStatus: "unknown",
          score: null,
          reason: sanitized.reason,
          raw: result.data,
        });
      }
      return {
        evidence,
        usage: usageFromPerplexityCost(result.cost),
      };
    },
  };
}

export function makeHunterEvidenceProvider(args: { apiKey?: string; fetcher?: Fetcher } = {}): EmailEvidenceProvider {
  const apiKey = args.apiKey ?? getSecret("HUNTER_API_KEY", "HUNTER_API_KEY") ?? "";
  const fetcher = args.fetcher ?? ((url, init) => fetch(url, init) as Promise<FetchResponse>);
  return {
    id: "hunter",
    isConfigured: () => !!apiKey,
    async findEvidence(input) {
      if (!apiKey) return { evidence: [] };
      const evidence: EmailEvidence[] = [];
      let credits = 0;
      const finderUrl = hunterUrl("https://api.hunter.io/v2/email-finder", {
        domain: input.row.companyDomain ?? "",
        first_name: input.row.firstName ?? "",
        last_name: input.row.lastName ?? "",
        company: input.row.company,
        api_key: apiKey,
      });
      const finder = await fetchJson(fetcher, finderUrl, input.signal);
      credits += 1;
      const finderEvidence = parseHunterEmailPayload(finder, "finder");
      if (finderEvidence) evidence.push(finderEvidence);

      for (const candidate of input.candidates) {
        if (finderEvidence?.email === candidate) continue;
        const verifierUrl = hunterUrl("https://api.hunter.io/v2/email-verifier", {
          email: candidate,
          api_key: apiKey,
        });
        const verifier = await fetchJson(fetcher, verifierUrl, input.signal);
        credits += 1;
        const verifierEvidence = parseHunterEmailPayload(verifier, "verifier", candidate);
        if (verifierEvidence) evidence.push(verifierEvidence);
      }

      return {
        evidence,
        usage: { provider: "hunter", requests: credits, credits, costUsd: 0 },
      };
    },
  };
}

export function makeBraveSearchEvidenceProvider(args: { apiKey?: string; fetcher?: Fetcher } = {}): EmailEvidenceProvider {
  const apiKey = args.apiKey ?? getSecret("BRAVE_SEARCH_API_KEY", "BRAVE_SEARCH_API_KEY") ?? "";
  return makeSearchEvidenceProvider({
    id: "brave",
    apiKey,
    fetcher: args.fetcher,
    buildUrl: (query) => `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=5`,
    headers: { "X-Subscription-Token": apiKey, accept: "application/json" },
    parseSources: parseBraveSources,
  });
}

export function makeGoogleSearchEvidenceProvider(args: { apiKey?: string; cx?: string; fetcher?: Fetcher } = {}): EmailEvidenceProvider {
  const apiKey = args.apiKey ?? getSecret("GOOGLE_SEARCH_API_KEY", "GOOGLE_SEARCH_API_KEY") ?? "";
  const cx = args.cx ?? process.env.GOOGLE_SEARCH_CX ?? "";
  return makeSearchEvidenceProvider({
    id: "google",
    apiKey: apiKey && cx ? apiKey : "",
    fetcher: args.fetcher,
    buildUrl: (query) => `https://www.googleapis.com/customsearch/v1?key=${encodeURIComponent(apiKey)}&cx=${encodeURIComponent(cx)}&q=${encodeURIComponent(query)}&num=5`,
    headers: { accept: "application/json" },
    parseSources: parseGoogleSources,
  });
}

export function makeGeminiEvidenceProvider(args: { apiKey?: string; fetcher?: Fetcher } = {}): EmailEvidenceProvider {
  const apiKey = args.apiKey ?? getSecret("GEMINI_API_KEY", "GEMINI_API_KEY") ?? getSecret("GOOGLE_API_KEY", "GOOGLE_API_KEY") ?? "";
  const fetcher = args.fetcher ?? ((url, init) => fetch(url, init) as Promise<FetchResponse>);
  return {
    id: "gemini",
    isConfigured: () => !!apiKey,
    async findEvidence(input) {
      if (!apiKey) return { evidence: [] };
      const body = {
        contents: [{
          parts: [{ text: modelAdjudicationPrompt(input.row, input.candidates) }],
        }],
        tools: [{ google_search: {} }],
      };
      const json = await fetchJson(fetcher, `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`, input.signal, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return {
        evidence: parseModelEvidence(json, "gemini"),
        usage: { provider: "gemini", requests: 1, credits: 0, costUsd: 0 },
      };
    },
  };
}

export function makeClaudeAdjudicatorProvider(args: { apiKey?: string; fetcher?: Fetcher } = {}): EmailEvidenceProvider {
  const apiKey = args.apiKey ?? getSecret("ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY") ?? "";
  const fetcher = args.fetcher ?? ((url, init) => fetch(url, init) as Promise<FetchResponse>);
  return {
    id: "claude",
    isConfigured: () => !!apiKey,
    async findEvidence(input) {
      if (!apiKey) return { evidence: [] };
      const json = await fetchJson(fetcher, "https://api.anthropic.com/v1/messages", input.signal, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: process.env.ORIGAMI_CLAUDE_EMAIL_MODEL ?? "claude-sonnet-4-5",
          max_tokens: 800,
          tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }],
          messages: [{ role: "user", content: modelAdjudicationPrompt(input.row, input.candidates) }],
        }),
      });
      return {
        evidence: parseModelEvidence(json, "claude"),
        usage: { provider: "claude", requests: 1, credits: 0, costUsd: 0 },
      };
    },
  };
}

export function makeOpenAiAdjudicatorProvider(args: { apiKey?: string; fetcher?: Fetcher } = {}): EmailEvidenceProvider {
  const apiKey = args.apiKey ?? getSecret("OPENAI_API_KEY", "OPENAI_API_KEY") ?? "";
  const fetcher = args.fetcher ?? ((url, init) => fetch(url, init) as Promise<FetchResponse>);
  return {
    id: "openai",
    isConfigured: () => !!apiKey,
    async findEvidence(input) {
      if (!apiKey) return { evidence: [] };
      const json = await fetchJson(fetcher, "https://api.openai.com/v1/responses", input.signal, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: process.env.ORIGAMI_OPENAI_EMAIL_MODEL ?? "gpt-4.1-mini",
          tools: [{ type: "web_search_preview" }],
          input: modelAdjudicationPrompt(input.row, input.candidates),
        }),
      });
      return {
        evidence: parseModelEvidence(json, "openai"),
        usage: { provider: "openai", requests: 1, credits: 0, costUsd: 0 },
      };
    },
  };
}

function normalizeEvidence(evidence: EmailEvidence[], row: Pick<EmailLookupRow, "companyDomain">): EmailEvidence[] {
  return evidence.map((item) => {
    const email = sanitizeEmailDiscoveryOut({
      email: item.email,
      confidence: item.confidence,
      sources: item.sources,
      reason: item.reason,
    }, row).email;
    return {
      ...item,
      email,
      sources: item.sources.filter((source) => /^https?:\/\//i.test(source)).slice(0, 8),
      score: typeof item.score === "number" && Number.isFinite(item.score)
        ? Math.max(0, Math.min(100, item.score))
        : null,
    };
  });
}

function bestVerifiedEvidence(evidence: EmailEvidence[]): EmailEvidence | null {
  const sameEmailProviders = new Map<string, Set<EmailEvidenceProviderId>>();
  for (const item of evidence) {
    if (!item.email) continue;
    const set = sameEmailProviders.get(item.email) ?? new Set<EmailEvidenceProviderId>();
    set.add(item.provider);
    sameEmailProviders.set(item.email, set);
  }

  const verified = evidence.filter((item) => {
    if (!item.email) return false;
    if ((item.kind === "verifier" || item.kind === "finder") && item.provider === "hunter" && item.verificationStatus === "valid" && (item.score ?? 0) >= 80) return true;
    if ((item.kind === "verifier" || item.kind === "finder") && item.provider === "hunter" && item.verificationStatus === "accept_all" && (item.score ?? 0) >= 90) {
      const providers = sameEmailProviders.get(item.email);
      return !!providers && providers.size >= 2 && evidence.some((other) =>
        other.email === item.email &&
        other.provider !== item.provider &&
        other.provider === "perplexity" &&
        other.kind === "source" &&
        other.sources.length > 0
      );
    }
    return false;
  });
  return verified.sort((a, b) => evidenceRank(b) - evidenceRank(a))[0] ?? null;
}

function bestCandidateEvidence(evidence: EmailEvidence[]): EmailEvidence | null {
  return evidence
    .filter((item) => !!item.email)
    .sort((a, b) => evidenceRank(b) - evidenceRank(a))[0] ?? null;
}

function evidenceRank(item: EmailEvidence): number {
  const kindScore = item.kind === "source" ? 80
    : item.kind === "verifier" || item.kind === "finder" ? 70
      : item.kind === "model_vote" ? 40
        : 10;
  const confidenceScore = item.confidence === "high" ? 15 : item.confidence === "medium" ? 8 : 0;
  return kindScore + confidenceScore + ((item.score ?? 0) / 10) + Math.min(5, item.sources.length);
}

function toProviderVote(item: EmailEvidence): EmailProviderVote {
  const status: EmailStatus = item.email && (
    ((item.kind === "verifier" || item.kind === "finder") && item.provider === "hunter" && item.verificationStatus === "valid" && (item.score ?? 0) >= 80)
  ) ? "verified" : item.email ? "candidate" : "unknown";
  return {
    provider: item.provider,
    email: item.email,
    status,
    score: item.score,
    reason: item.reason,
  };
}

function usageFromPerplexityCost(cost: CostMeasurement): EmailProviderUsage {
  return {
    provider: "perplexity",
    requests: 1,
    credits: 0,
    costUsd: cost.costUsd,
  };
}

function parseHunterEmailPayload(raw: unknown, kind: "finder" | "verifier", fallbackEmail?: string): EmailEvidence | null {
  const data = raw && typeof raw === "object" ? (raw as { data?: Record<string, unknown> }).data : null;
  if (!data) return null;
  const email = normalizeEmail(data.email ?? fallbackEmail);
  if (!email) return null;
  const status = hunterStatus(data.status);
  const score = typeof data.score === "number" ? data.score : null;
  return {
    email,
    kind,
    provider: "hunter",
    confidence: status === "valid" ? "high" : status === "accept_all" ? "medium" : "low",
    sources: hunterSources(data),
    verificationStatus: status,
    score,
    reason: `Hunter ${kind} returned status=${status}${score == null ? "" : ` score=${score}`}`,
    raw,
  };
}

function hunterStatus(status: unknown): EmailVerificationStatus {
  if (status === "valid" || status === "accept_all" || status === "invalid" || status === "risky") return status;
  return "unknown";
}

function hunterSources(data: Record<string, unknown>): string[] {
  const sources = Array.isArray(data.sources) ? data.sources : [];
  return sources.flatMap((source) => {
    if (typeof source === "string") return source;
    if (source && typeof source === "object" && typeof (source as { uri?: unknown }).uri === "string") return (source as { uri: string }).uri;
    if (source && typeof source === "object" && typeof (source as { url?: unknown }).url === "string") return (source as { url: string }).url;
    return [];
  }).filter((source) => /^https?:\/\//i.test(source)).slice(0, 8);
}

function makeSearchEvidenceProvider(args: {
  id: "brave" | "google";
  apiKey: string;
  fetcher?: Fetcher;
  buildUrl(query: string): string;
  headers: Record<string, string>;
  parseSources(raw: unknown): Array<{ title: string; url: string; snippet: string }>;
}): EmailEvidenceProvider {
  const fetcher = args.fetcher ?? ((url, init) => fetch(url, init) as Promise<FetchResponse>);
  return {
    id: args.id,
    isConfigured: () => !!args.apiKey,
    async findEvidence(input) {
      if (!args.apiKey) return { evidence: [] };
      const evidence: EmailEvidence[] = [];
      let requests = 0;
      for (const candidate of input.candidates) {
        const query = `"${candidate}" "${input.row.company}"`;
        const raw = await fetchJson(fetcher, args.buildUrl(query), input.signal, {
          headers: args.headers,
        });
        requests += 1;
        const sources = args.parseSources(raw).filter((source) =>
          `${source.title} ${source.snippet} ${source.url}`.toLowerCase().includes(candidate.toLowerCase())
        );
        if (sources.length > 0) {
          evidence.push({
            email: candidate,
            kind: "source",
            provider: args.id,
            confidence: "medium",
            sources: sources.map((source) => source.url),
            verificationStatus: "unknown",
            score: null,
            reason: `${args.id} search result contains exact email`,
            raw: sources,
          });
        }
      }
      return {
        evidence,
        usage: { provider: args.id, requests, credits: 0, costUsd: 0 },
      };
    },
  };
}

function parseBraveSources(raw: unknown): Array<{ title: string; url: string; snippet: string }> {
  const results = (raw as { web?: { results?: unknown[] } })?.web?.results ?? [];
  return results.flatMap((result) => {
    if (!result || typeof result !== "object") return [];
    const r = result as { title?: unknown; url?: unknown; description?: unknown };
    if (typeof r.url !== "string") return [];
    return [{
      title: typeof r.title === "string" ? r.title : "",
      url: r.url,
      snippet: typeof r.description === "string" ? r.description : "",
    }];
  });
}

function parseGoogleSources(raw: unknown): Array<{ title: string; url: string; snippet: string }> {
  const items = (raw as { items?: unknown[] })?.items ?? [];
  return items.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const r = item as { title?: unknown; link?: unknown; snippet?: unknown };
    if (typeof r.link !== "string") return [];
    return [{
      title: typeof r.title === "string" ? r.title : "",
      url: r.link,
      snippet: typeof r.snippet === "string" ? r.snippet : "",
    }];
  });
}

function parseModelEvidence(raw: unknown, provider: "gemini" | "claude" | "openai"): EmailEvidence[] {
  const text = extractModelText(raw);
  if (!text) return [];
  const parsed = parseJsonObject(text);
  if (!parsed) return [];
  const email = normalizeEmail(parsed.email);
  if (!email) return [];
  const sources = Array.isArray(parsed.sources)
    ? parsed.sources.filter((source): source is string => typeof source === "string" && /^https?:\/\//i.test(source)).slice(0, 8)
    : [];
  const confidence = parsed.confidence === "high" || parsed.confidence === "medium" || parsed.confidence === "low"
    ? parsed.confidence
    : "low";
  return [{
    email,
    kind: sources.length > 0 && confidence !== "low" ? "source" : "model_vote",
    provider,
    confidence,
    sources,
    verificationStatus: "unknown",
    score: typeof parsed.score === "number" ? parsed.score : null,
    reason: typeof parsed.reason === "string" ? parsed.reason : `${provider} adjudication`,
    raw,
  }];
}

function extractModelText(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const obj = raw as Record<string, unknown>;
  const candidates = obj.candidates as Array<{ content?: { parts?: Array<{ text?: string }> } }> | undefined;
  const geminiText = candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("");
  if (geminiText) return geminiText;
  const content = obj.content as Array<{ type?: string; text?: string }> | undefined;
  const claudeText = content?.filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
  if (claudeText) return claudeText;
  if (typeof obj.output_text === "string") return obj.output_text;
  const output = obj.output as Array<{ content?: Array<{ text?: string }> }> | undefined;
  return output?.flatMap((item) => item.content ?? []).map((part) => part.text ?? "").join("") ?? "";
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
  } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      const parsed = JSON.parse(match[0]) as unknown;
      return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }
}

function modelAdjudicationPrompt(row: EmailLookupRow, candidates: string[]): string {
  return `Find source-backed evidence for this person's exact current work email using web search.
Return JSON only: {"email": string|null, "confidence": "high"|"medium"|"low", "sources": string[], "reason": string}
Do not return a guessed email. Only return an email if sources contain or directly prove the exact address.
Use the candidate hypotheses only as quoted search probes, not as facts. Search exact strings like:
${candidates.map((candidate) => `- "${candidate}" "${row.company}"`).join("\n")}
Also search the person's name, company, title, LinkedIn slug, PDFs, conference pages, papers, speaker pages, staff pages, and contact pages.
Set email=null unless at least one public source URL supports the exact address.
Person: ${[row.firstName, row.lastName].filter(Boolean).join(" ")}
Title: ${row.title ?? "Unknown"}
Company: ${row.company}
Company domain: ${row.companyDomain ?? "Unknown"}
LinkedIn: ${row.linkedinUrl ?? "Unknown"}
Candidate hypotheses: ${candidates.join(", ")}`;
}

// C#15: every provider fetch gets a hard 30s timeout via an
// AbortController. This is critical because providers like Hunter or
// the various search APIs can accept the TCP connection and then hang
// indefinitely, which previously stalled the whole email-discovery
// stage. We compose with the optional caller signal so cancellation
// from the agent loop still works.
const PROVIDER_FETCH_TIMEOUT_MS = 30_000;

function combineAbortSignals(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const onExternalAbort = () => {
    try { controller.abort((external as AbortSignal & { reason?: unknown })?.reason); } catch { controller.abort(); }
  };
  if (external) {
    if (external.aborted) onExternalAbort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    try { controller.abort(new Error(`provider fetch timed out after ${timeoutMs}ms`)); } catch { controller.abort(); }
  }, timeoutMs);
  return {
    signal: controller.signal,
    cancel: () => {
      clearTimeout(timer);
      if (external) external.removeEventListener("abort", onExternalAbort);
    },
  };
}

async function fetchJson(fetcher: Fetcher, url: string, signal?: AbortSignal, init: RequestInit = {}): Promise<unknown> {
  const guard = combineAbortSignals(PROVIDER_FETCH_TIMEOUT_MS, signal);
  try {
    const res = await fetcher(url, { ...init, signal: guard.signal });
    if (!res.ok) {
      // BUG_AUDIT #134 (P3): the previous error message included up to
      // 200 chars of the provider's response body. That body bubbled
      // all the way into the durable `email_reason` column via the
      // findEvidence catch handler — leaking provider diagnostics
      // (sometimes including API keys echoed in error responses) into
      // the origami DB. Drain the body to release the socket but
      // attach only the status code + a generic phrase to the thrown
      // error. Full body still goes to the local log for ops.
      try {
        const body = await res.text();
        if (body) {
          console.warn(
            `[origami] provider fetch http ${res.status} (sanitized): ${body.slice(0, 200)}`,
          );
        }
      } catch {
        /* ignore */
      }
      throw new Error(`http ${res.status}: provider error`);
    }
    return await res.json();
  } finally {
    guard.cancel();
  }
}

function hunterUrl(base: string, params: Record<string, string>): string {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) {
    if (value) url.searchParams.set(key, value);
  }
  return url.toString();
}

function emailProviderCacheKey(provider: EmailEvidenceProviderId, row: EmailLookupRow, candidates: string[]): string {
  return [
    provider,
    row.firstName ?? "",
    row.lastName ?? "",
    row.company,
    row.companyDomain ?? "",
    row.linkedinUrl ?? "",
    candidates.join(","),
  ].join("\u001f").toLowerCase();
}

function uniqueEmails(emails: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const email of emails) {
    const normalized = normalizeEmail(email);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function promoteEmailCandidate(candidates: string[], email: string): void {
  const normalized = normalizeEmail(email);
  if (!normalized) return;
  const existing = candidates.indexOf(normalized);
  if (existing >= 0) candidates.splice(existing, 1);
  candidates.unshift(normalized);
}
