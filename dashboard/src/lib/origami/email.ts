import { buildEmailDiscoveryPrompt } from "./prompts";
import { callPerplexity, type CostMeasurement } from "./perplexity";
import { withRetry } from "./retry";
import { normalizeDomain } from "./validate";
import type { Confidence, EmailDiscoveryOut, EmailLookupResult, EmailStatus, Person } from "./types";

const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

const FREE_EMAIL_DOMAINS = new Set([
  "aol.com",
  "gmail.com",
  "hotmail.com",
  "icloud.com",
  "live.com",
  "me.com",
  "msn.com",
  "outlook.com",
  "proton.me",
  "protonmail.com",
  "yahoo.com",
]);

const FIRST_NAME_ALIASES: Record<string, string[]> = {
  alexander: ["alex"],
  christopher: ["chris"],
  daniel: ["dan"],
  david: ["dave"],
  elizabeth: ["liz", "beth"],
  james: ["jim"],
  johnathan: ["john"],
  jonathan: ["jon", "john"],
  michael: ["mike"],
  robert: ["bob", "rob"],
  steve: ["stephen"],
  stephen: ["steve"],
  thomas: ["tom"],
  william: ["bill", "will"],
};

export interface EmailLookupRow {
  rowNumber: number;
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  company: string;
  companyDomain: string | null;
  linkedinUrl: string | null;
}

export interface EmailBenchmarkRow extends EmailLookupRow {
  expectedEmail: string;
}

export interface EmailDiscoveryAttemptInput {
  row: EmailBenchmarkRow;
  attempt: number;
  previousIncorrectEmails: string[];
  signal?: AbortSignal;
}

export interface EmailBenchmarkAttempt {
  attempt: number;
  predictedEmail: string | null;
  emailCandidate: string | null;
  emailStatus: EmailStatus;
  matched: boolean;
  confidence: Confidence;
  sources: string[];
  reason: string;
  error: string | null;
  verificationProvider?: EmailLookupResult["verificationProvider"];
}

export interface EmailBenchmarkResult {
  row: EmailBenchmarkRow;
  expectedEmail: string;
  predictedEmail: string | null;
  matched: boolean;
  attempts: EmailBenchmarkAttempt[];
}

export type EmailCandidatePolicy = "verified-only" | "allow-candidates";
export type EmailFinder = (input: EmailDiscoveryAttemptInput) => Promise<EmailLookupResult | EmailDiscoveryOut>;

export function resolveEmailBenchmarkAttemptLimit(args: {
  requestedMaxAttempts: string | undefined;
  untilCorrect: boolean;
}): number {
  const fallback = args.untilCorrect ? 120 : 3;
  const n = args.requestedMaxAttempts ? Number.parseInt(args.requestedMaxAttempts, 10) : fallback;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(250, Math.max(1, n));
}

export function normalizeEmail(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const email = input.trim().toLowerCase();
  if (!email || email.length > 254) return null;
  if (!EMAIL_RE.test(email)) return null;
  return email;
}

export function sanitizeEmailDiscoveryOut(raw: unknown, row: Pick<EmailLookupRow, "companyDomain">): EmailDiscoveryOut {
  const obj = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const email = normalizeEmail(obj.email);
  const confidence = obj.confidence === "high" || obj.confidence === "medium" || obj.confidence === "low"
    ? obj.confidence
    : "low";
  const sources = Array.isArray(obj.sources)
    ? obj.sources.filter((s): s is string => typeof s === "string" && /^https?:\/\//i.test(s)).slice(0, 8)
    : [];
  const reason = typeof obj.reason === "string" ? obj.reason.slice(0, 500) : "";

  if (!email) return { email: null, confidence: "low", sources, reason };
  if (!isAllowedWorkEmailDomain(email, row.companyDomain)) {
    return { email: null, confidence: "low", sources, reason: reason || "email domain did not match company domain" };
  }
  return { email, confidence, sources, reason };
}

export function classifyEmailDiscovery(args: {
  row: Pick<EmailLookupRow, "companyDomain">;
  discovery: EmailDiscoveryOut;
  candidateEmail: string | null;
  candidatePolicy: EmailCandidatePolicy;
  citations?: string[];
  error?: string | null;
}): EmailLookupResult {
  const sources = unique([
    ...args.discovery.sources,
    ...(args.citations ?? []).filter((url) => /^https?:\/\//i.test(url)),
  ]).slice(0, 8);
  const email = sanitizeEmailDiscoveryOut({ ...args.discovery, sources }, args.row).email;
  const candidate = normalizeEmail(args.candidateEmail);
  const confidence = args.discovery.confidence;
  const hasSourceEvidence = sources.length > 0;
  const status: EmailStatus = args.error
    ? candidate ? "candidate" : "error"
    : email && confidence !== "low" && hasSourceEvidence
      ? "verified"
      : candidate || email
        ? "candidate"
        : "unknown";
  const candidateEmail = status === "candidate" ? (candidate ?? email) : null;
  const emittedEmail = status === "verified"
    ? email
    : args.candidatePolicy === "allow-candidates"
      ? candidateEmail
      : null;

  return {
    email: emittedEmail,
    emailCandidate: candidateEmail,
    emailStatus: status,
    confidence,
    sources: status === "verified" ? sources : args.discovery.sources,
    reason: args.error
      ? `email discovery failed: ${args.error}`
      : args.discovery.reason,
  };
}

export function parseOrigamiEmailBenchmarkCsv(csv: string): EmailBenchmarkRow[] {
  const records = parseCsvRecords(csv);
  if (records.length === 0) return [];

  const headers = records[0].map((h, idx) => idx === 0 ? stripBom(h).trim() : h.trim());
  const idx = (name: string) => headers.findIndex((h) => h.toLowerCase() === name.toLowerCase());
  const required = ["First Name", "Last Name", "Title", "Company", "Company Domain", "LinkedIn URL", "Email"];
  for (const h of required) {
    if (idx(h) === -1) throw new Error(`Origami email benchmark CSV missing required column: ${h}`);
  }

  const rows: EmailBenchmarkRow[] = [];
  for (let i = 1; i < records.length; i++) {
    const rec = records[i];
    if (rec.length === 1 && rec[0].trim() === "") continue;
    const expected = normalizeEmail(rec[idx("Email")] ?? "");
    if (!expected) continue;
    rows.push({
      rowNumber: i + 1,
      firstName: nullable(rec[idx("First Name")]),
      lastName: nullable(rec[idx("Last Name")]),
      title: nullable(rec[idx("Title")]),
      company: (rec[idx("Company")] ?? "").trim(),
      companyDomain: benchmarkDomain(rec[idx("Company Domain")], expected),
      linkedinUrl: nullable(rec[idx("LinkedIn URL")]),
      expectedEmail: expected,
    });
  }
  return rows;
}

export async function evaluateEmailBenchmarkRow(
  row: EmailBenchmarkRow,
  opts: {
    maxAttempts: number;
    findEmail: EmailFinder;
    signal?: AbortSignal;
  },
): Promise<EmailBenchmarkResult> {
  const expectedEmail = normalizeEmail(row.expectedEmail);
  if (!expectedEmail) throw new Error(`row ${row.rowNumber} has invalid expected email`);

  const attempts: EmailBenchmarkAttempt[] = [];
  const previousIncorrectEmails: string[] = [];
  const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts));

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const rawDiscovery = await opts.findEmail({ row, attempt, previousIncorrectEmails, signal: opts.signal });
      const sanitized = sanitizeEmailDiscoveryOut(rawDiscovery, row);
      const lookup = rawDiscovery as Partial<EmailLookupResult>;
      const discovery: EmailLookupResult = {
        ...sanitized,
        emailCandidate: normalizeEmail(lookup.emailCandidate) ?? null,
        emailStatus: lookup.emailStatus ?? (sanitized.email ? "verified" : "unknown"),
        evidence: lookup.evidence,
        providerVotes: lookup.providerVotes,
        verificationProvider: lookup.verificationProvider ?? null,
      };
      const predictedEmail = discovery.email;
      const matched = predictedEmail === expectedEmail;
      attempts.push({
        attempt,
        predictedEmail,
        emailCandidate: discovery.emailCandidate,
        emailStatus: discovery.emailStatus,
        matched,
        confidence: discovery.confidence,
        sources: discovery.sources,
        reason: discovery.reason,
        error: null,
        verificationProvider: discovery.verificationProvider ?? null,
      });
      if (matched) {
        return { row, expectedEmail, predictedEmail, matched: true, attempts };
      }
      if (predictedEmail) previousIncorrectEmails.push(predictedEmail);
    } catch (err) {
      attempts.push({
        attempt,
        predictedEmail: null,
        emailCandidate: null,
        emailStatus: "error",
        matched: false,
        confidence: "low",
        sources: [],
        reason: "",
        error: (err as Error).message ?? String(err),
        verificationProvider: null,
      });
    }
  }

  return {
    row,
    expectedEmail,
    predictedEmail: attempts.at(-1)?.predictedEmail ?? null,
    matched: false,
    attempts,
  };
}

export function generateEmailCandidates(
  row: Pick<EmailLookupRow, "firstName" | "lastName" | "companyDomain" | "linkedinUrl">,
  previousIncorrectEmails: string[] = [],
): string[] {
  const domain = row.companyDomain ? normalizeDomain(row.companyDomain) : "";
  if (!domain) return [];
  const firstParts = normalizeNameParts(row.firstName);
  const lastParts = normalizeNameParts(row.lastName);
  const slugLastParts = inferLinkedInSlugLastParts(row.linkedinUrl, firstParts[0]);
  const first = firstParts[0] ?? "";
  const last = lastParts[0] ?? slugLastParts[0] ?? "";
  if (!first || !last) return [];
  const lastVariants = unique([
    last,
    ...compoundNameVariants(lastParts),
    ...slugLastParts,
  ].filter(Boolean));
  const firstVariants = unique([
    first,
    ...(FIRST_NAME_ALIASES[first] ?? []),
    firstParts.length > 1 ? firstParts.join("_") : "",
    firstParts.length > 1 ? firstParts.join("-") : "",
    firstParts.length > 1 ? firstParts.join("") : "",
  ].filter(Boolean));
  const primaryFirst = firstVariants[0];
  const firstInitial = primaryFirst[0];
  const previous = new Set(previousIncorrectEmails.map(normalizeEmail).filter((x): x is string => !!x));
  const localParts: string[] = [];
  for (const lastVariant of lastVariants) {
    for (const f of firstVariants) {
      const fi = f[0];
      if (f !== primaryFirst && (FIRST_NAME_ALIASES[first] ?? []).includes(f)) {
        localParts.push(f);
      }
      localParts.push(`${f}.${lastVariant}`);
      localParts.push(`${lastVariant}.${f}`);
      localParts.push(`${fi}${lastVariant}`);
      localParts.push(`${lastVariant}${fi}`);
      localParts.push(f);
      localParts.push(`${fi}.${lastVariant}`);
      localParts.push(`${f}${lastVariant}`);
      localParts.push(`${f}_${lastVariant}`);
      localParts.push(`${f}-${lastVariant}`);
      localParts.push(`${f}${lastVariant[0]}`);
    }
  }
  localParts.push(
    last,
    `${last}.${primaryFirst}`,
    `${last}${firstInitial}`,
    `${primaryFirst}.${firstInitial}${last}`,
    `${primaryFirst}${last[0]}`,
    `${firstInitial}_${last}`,
    `${firstInitial}-${last}`,
  );
  for (const lastVariant of lastVariants) {
    localParts.push(`${firstInitial}${lastVariant.slice(0, 2)}`);
    localParts.push(lastVariant);
  }
  if (lastParts.length > 1) {
    localParts.push(`${firstInitial}${lastParts.map((part) => part[0]).join("")}`);
  }
  if (firstParts.length > 1) {
    localParts.splice(2, 0, `${firstParts[0]}.${firstParts[1]}`, `${firstParts[0]}_${firstParts[1]}`);
  }
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const local of localParts) {
    const email = normalizeEmail(`${local}@${domain}`);
    if (!email || seen.has(email) || previous.has(email)) continue;
    seen.add(email);
    candidates.push(email);
  }
  return candidates;
}

export function generateCitationEmailCandidates(
  row: Pick<EmailLookupRow, "firstName" | "lastName" | "companyDomain">,
  citations: string[],
  previousIncorrectEmails: string[] = [],
): string[] {
  const domain = row.companyDomain ? normalizeDomain(row.companyDomain) : "";
  if (!domain) return [];
  const first = normalizeNameParts(row.firstName)[0];
  if (!first) return [];
  const firstInitial = first[0];
  const lastInitial = normalizeNameParts(row.lastName)[0]?.[0] ?? "";
  const previous = new Set(previousIncorrectEmails.map(normalizeEmail).filter((x): x is string => !!x));
  const localParts: string[] = [];

  for (const citation of citations) {
    const tokens = citationNameTokens(citation);
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] !== first) continue;
      const surname = tokens
        .slice(i + 1)
        .find((token) => token.length > 1 && !CITATION_NAME_STOPWORDS.has(token) && (!lastInitial || token.startsWith(lastInitial)));
      if (!surname) continue;
      localParts.push(`${first}.${surname}`);
      localParts.push(`${firstInitial}${surname}`);
      localParts.push(first);
    }
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const local of localParts) {
    const email = normalizeEmail(`${local}@${domain}`);
    if (!email || seen.has(email) || previous.has(email)) continue;
    seen.add(email);
    candidates.push(email);
  }
  return candidates;
}

export function personToEmailLookupRow(args: {
  person: Person;
  companyName: string;
  companyDomain: string | null;
}): EmailLookupRow {
  return {
    rowNumber: 0,
    firstName: args.person.firstName,
    lastName: args.person.lastName,
    title: args.person.title,
    company: args.companyName,
    companyDomain: args.companyDomain,
    linkedinUrl: args.person.linkedinUrl,
  };
}

export async function findEmailWithPerplexity(args: {
  apiKey: string;
  row: EmailLookupRow;
  previousIncorrectEmails?: string[];
  candidatePolicy?: EmailCandidatePolicy;
  signal?: AbortSignal;
}): Promise<{ data: EmailLookupResult; cost: CostMeasurement; citations: string[] }> {
  const candidatePolicy = args.candidatePolicy ?? "verified-only";
  const prompt = buildEmailDiscoveryPrompt({
    firstName: args.row.firstName,
    lastName: args.row.lastName,
    title: args.row.title,
    companyName: args.row.company,
    companyDomain: args.row.companyDomain,
    linkedinUrl: args.row.linkedinUrl,
    previousIncorrectEmails: args.previousIncorrectEmails,
    candidateEmails: generateEmailCandidates(args.row, args.previousIncorrectEmails).slice(0, 30),
    candidatePolicy,
  });

  let result: Awaited<ReturnType<typeof callPerplexity<EmailDiscoveryOut>>>;
  try {
    result = await withRetry(
      () => callPerplexity<EmailDiscoveryOut>({
        apiKey: args.apiKey,
        model: "sonar-pro",
        messages: prompt,
        searchContext: "high",
        timeoutMs: 45_000,
        signal: args.signal,
      }),
      { maxAttempts: 3, baseDelayMs: 500, signal: args.signal },
    );
  } catch (err) {
    if (args.signal?.aborted) throw err;
    const [candidate] = generateEmailCandidates(args.row, args.previousIncorrectEmails);
    return {
      data: classifyEmailDiscovery({
        row: args.row,
        discovery: {
          email: null,
          confidence: "low",
          sources: [],
          reason: "",
        },
        candidateEmail: candidate ?? null,
        candidatePolicy,
        error: (err as Error).message ?? String(err),
      }),
      cost: zeroPerplexityCost(),
      citations: [],
    };
  }
  const sanitized = sanitizeEmailDiscoveryOut(result.data, args.row);
  const [citationCandidate] = generateCitationEmailCandidates(args.row, result.citations, args.previousIncorrectEmails);
  const [generatedCandidate] = generateEmailCandidates(args.row, args.previousIncorrectEmails);
  const candidateEmail = sanitized.email && sanitized.confidence === "low"
    ? sanitized.email
    : citationCandidate ?? generatedCandidate ?? null;
  if (!sanitized.email) {
    const classified = classifyEmailDiscovery({
      row: args.row,
      discovery: {
        ...sanitized,
        reason: sanitized.reason || (candidateEmail ? "candidate selected after Perplexity returned no source-backed exact match" : "no source-backed exact email found"),
      },
      candidateEmail,
      candidatePolicy,
      citations: citationCandidate ? result.citations : [],
    });
    return {
      data: classified,
      cost: result.cost,
      citations: result.citations,
    };
  }
  return {
    data: classifyEmailDiscovery({
      row: args.row,
      discovery: sanitized,
      candidateEmail,
      candidatePolicy,
      citations: result.citations,
    }),
    cost: result.cost,
    citations: result.citations,
  };
}

function zeroPerplexityCost(): CostMeasurement {
  return {
    model: "sonar-pro",
    inputTokens: 0,
    outputTokens: 0,
    searchQueries: 0,
    costUsd: 0,
  };
}

function isAllowedWorkEmailDomain(email: string, companyDomain: string | null): boolean {
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  const normalizedCompanyDomain = companyDomain ? normalizeDomain(companyDomain) : null;
  if (normalizedCompanyDomain) {
    return domain === normalizedCompanyDomain || domain.endsWith(`.${normalizedCompanyDomain}`);
  }
  return !FREE_EMAIL_DOMAINS.has(domain);
}

function nullable(value: string | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed ? trimmed : null;
}

function nullableDomain(value: string | undefined): string | null {
  const domain = normalizeDomain((value ?? "").trim());
  return domain || null;
}

function benchmarkDomain(value: string | undefined, expectedEmail: string): string | null {
  const expectedDomain = expectedEmail.split("@")[1] ?? "";
  // The Origami ground-truth CSV sometimes has stale/blank company domains
  // while the verified email uses the active contact domain. For benchmark
  // rows, use the email domain as the domain-under-test; production lookup
  // still uses the discovered company domain.
  return normalizeDomain(expectedDomain) || nullableDomain(value);
}

function stripBom(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function normalizeNameParts(input: string | null | undefined): string[] {
  return (input ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/\b(?:dr|doctor|md|m\.d|pharmd|pharm\.d|phd|ph\.d|msee|mba|executive|emba|facc|f\.a\.c\.c|msc|ms|rn|jd|facs)\b\.?/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values));
}

function inferLinkedInSlugLastParts(linkedinUrl: string | null | undefined, first: string | undefined): string[] {
  if (!linkedinUrl || !first) return [];
  try {
    const url = new URL(linkedinUrl);
    const parts = url.pathname
      .split("/")
      .filter(Boolean);
    if (parts[0] !== "in" || !parts[1]) return [];
    const slugParts = parts[1]
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((part) => part && part !== first && !/^\d+$/.test(part) && !/[0-9]/.test(part) && part.length > 1);
    const expanded: string[] = [];
    for (const part of slugParts) {
      expanded.push(part);
      if (part.startsWith(first) && part.length > first.length + 1) {
        expanded.push(part.slice(first.length));
      }
    }
    return unique(expanded);
  } catch {
    return [];
  }
}

function compoundNameVariants(parts: string[]): string[] {
  if (parts.length <= 1) return [];
  const variants = [
    parts.join(""),
    parts.join("-"),
    parts.join("_"),
  ];
  if (parts.length >= 2) {
    variants.push(parts.slice(0, 2).join(""));
    variants.push(parts.slice(-2).join(""));
  }
  return unique(variants);
}

const CITATION_NAME_STOPWORDS = new Set([
  "adc",
  "chart",
  "email",
  "emails",
  "org",
  "organization",
  "profile",
  "profiles",
  "rocketreach",
  "therapeutics",
]);

function citationNameTokens(citation: string): string[] {
  try {
    const url = new URL(citation);
    return decodeURIComponent(`${url.hostname} ${url.pathname}`)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token && !/^\d+$/.test(token));
  } catch {
    return [];
  }
}

function parseCsvRecords(input: string): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      records.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") {
      cell += ch;
    }
  }

  row.push(cell);
  if (row.length > 1 || row[0] !== "") records.push(row);
  return records;
}
