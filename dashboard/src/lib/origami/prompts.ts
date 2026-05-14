// All prompt templates for the Origami pipeline. Centralized so the
// auditor and the cross-verify prompt can be tuned independently of the
// agent loop. Each `build…` function returns `{system, user}` strings.

export interface ChatMessages {
  system: string;
  user: string;
}

// ─────────────────────────────────────────────────────────────────────
// 1. Plan + Shard
// ─────────────────────────────────────────────────────────────────────

// C#13: prompt and validator MUST agree on the shard schema. The
// validator requires both `lens` AND `query` per shard (the query is
// the operative search string for the deep-research agent; the lens
// is the human-readable label). Earlier prompts asked for `lens` +
// `rationale`, so a model that obeyed the prompt failed validation
// and retried indefinitely. Aligning the prompt fixes the loop.
const PLAN_SYSTEM = `You are a B2B prospecting strategist. Your job is to convert a natural-language ICP (Ideal Customer Profile) description into a structured search plan that will be executed by parallel research agents.

Output strict JSON only — no prose, no markdown fences. Schema:
{
  "roleTargets": string[],     // e.g. ["VP Biostatistics", "Head of Statistical Programming"]
  "signals": string[],          // buying signals to surface, e.g. ["recent funding round", "AI/ML hiring"]
  "targetCount": number,        // how many leads to find total
  "shards": [                   // K orthogonal "search lenses" — by region / therapeutic area / funding stage / employee band
    {
      "lens": string,           // human-readable label, e.g. "oncology biotechs, US, Series B+"
      "query": string,          // concrete search query the deep-research agent will run
      "rationale": string       // optional: short justification for why this shard matters
    }
  ]
}

Both \`lens\` AND \`query\` are REQUIRED on every shard — \`query\` must be a non-empty search string that a deep-research agent can run directly.

The shards must be ORTHOGONAL: minimal overlap, so K parallel deep-research agents can fan out without redundant work. Aim for K shards as specified by the user.`;

export function buildPlanPrompt(args: { icp: string; targetCount: number; shardCount: number }): ChatMessages {
  return {
    system: PLAN_SYSTEM,
    user: `ICP: ${args.icp}

Target: ${args.targetCount} leads across ${args.shardCount} parallel shards.
Decompose into exactly ${args.shardCount} orthogonal search lenses.
Return JSON only.`,
  };
}

// ─────────────────────────────────────────────────────────────────────
// 1b. Direct people listing (small academic/research prompts)
// ─────────────────────────────────────────────────────────────────────

const DIRECT_PEOPLE_SYSTEM = `You are a precise open-web research assistant. The user asked for a short list of people, not a company prospecting campaign.

Output strict JSON only — no prose, no markdown fences. Schema:
{
  "people": [
    {
      "firstName": string,
      "lastName": string,
      "title": string | null,
      "organization": string | null,
      "oneSentence": string,
      "sources": string[]
    }
  ]
}

Rules:
- Return exactly the requested number of people when the evidence supports it.
- Use public web evidence only.
- Do NOT include LinkedIn URLs.
- Each oneSentence must be one concise sentence explaining the clinical-AI relevance.`;

export function buildDirectPeoplePrompt(args: { prompt: string; targetCount: number }): ChatMessages {
  return {
    system: DIRECT_PEOPLE_SYSTEM,
    user: `Prompt: ${args.prompt}

Return ${args.targetCount} people. Return JSON only.`,
  };
}

// ─────────────────────────────────────────────────────────────────────
// 2. Company discovery (Sonar Deep Research, per shard)
// ─────────────────────────────────────────────────────────────────────

const COMPANY_DISCOVERY_SYSTEM = `You are a B2B research agent. Find companies matching the search lens by scouring the open web — company sites, news, funding databases, job postings, regulatory filings.

Output strict JSON only — no prose, no markdown fences. Schema:
{
  "companies": [
    {
      "name": string,
      "domain": string | null,             // bare domain only, e.g. "tempero.bio"
      "headcountEstimate": number | null,  // approximate employee count
      "whyFit": string,                    // 1-2 sentences
      "sources": string[]                  // ≥2 source URLs you actually found this on
    }
  ]
}

CRITICAL ANTI-HALLUCINATION RULES:
- Only include a company if you found at least 2 distinct source URLs that confirm it exists and matches the lens.
- If you can't find ≥2 sources, omit the company. Do NOT pad the list.
- Do NOT invent domains. If you can't verify the domain from a source URL, set domain to null.
- Do NOT infer headcount; if not stated in a source, set headcountEstimate to null.`;

export function buildCompanyDiscoveryPrompt(args: {
  lens: string;
  roleTargets: string[];
  perShardTarget: number;
}): ChatMessages {
  return {
    system: COMPANY_DISCOVERY_SYSTEM,
    user: `Search lens: ${args.lens}

We're looking for companies that employ people in roles like: ${args.roleTargets.join(", ")}.

Find approximately ${args.perShardTarget} companies matching this lens. Return JSON only.`,
  };
}

// ─────────────────────────────────────────────────────────────────────
// 3. Person discovery + research (Sonar Pro, per company)
// ─────────────────────────────────────────────────────────────────────

const PERSON_DISCOVERY_SYSTEM = `You are a B2B research agent. For a given company, find the specific person matching the role target. Return their public LinkedIn profile URL only if you can verify it from an open-web source. Also surface their recent professional activity.

Output strict JSON only — no prose, no markdown fences. Schema:
{
  "firstName": string | null,
  "lastName": string | null,
  "title": string | null,
  "linkedinUrl": string | null,                // canonical https://www.linkedin.com/in/<slug> only
  "location": string | null,                   // e.g. "San Francisco Bay Area, United States, North America"
  "linkedinActivity": "Active — last 30 days" | "Active — 1–3 months ago" | "Active — 3–6 months ago" | "Quiet — 6+ months ago" | "No activity found" | null,
  "researchBullets": [{ "text": string, "sourceUrl": string }],
  "confidence": "high" | "medium" | "low"
}

CRITICAL ANTI-HALLUCINATION RULES:
- If you cannot find this person on the open web with at least one verifiable source, set firstName=null, confidence="low" and stop.
- DO NOT INVENT. Do NOT infer from company size or title patterns.
- LinkedIn URL must be canonical: https://www.linkedin.com/in/<slug> only — never /company/, /jobs/, /pub/, etc.
- Every research bullet must have a source URL you actually visited (not a guessed URL).
- "high" confidence = you have a direct LinkedIn page or company-page citation. "medium" = secondary press / interview cite. "low" = inferred or single weak source.`;

export function buildPersonDiscoveryPrompt(args: {
  companyName: string;
  domain: string | null;
  roleTargets: string[];
}): ChatMessages {
  const where = args.domain ? `${args.companyName} (${args.domain})` : args.companyName;
  return {
    system: PERSON_DISCOVERY_SYSTEM,
    user: `Company: ${where}
Role target (any of these): ${args.roleTargets.join(" / ")}

Find the most senior person currently in this role at this company. Return JSON only.`,
  };
}

// ─────────────────────────────────────────────────────────────────────
// 4. Cross-verification (Sonar Pro, per person — DELIBERATELY DIFFERENT phrasing)
// ─────────────────────────────────────────────────────────────────────

const CROSS_VERIFY_SYSTEM = `You are a fact-checker. The question is narrow and specific: confirm a single person's identity at a company, citing public-web evidence.

Output strict JSON only — no prose, no markdown fences. Schema:
{
  "firstName": string | null,
  "lastName": string | null,
  "linkedinUrl": string | null
}

Hard rules:
- Only return a LinkedIn URL if you can cite a source you actually visited. Canonical form only: https://www.linkedin.com/in/<slug>.
- If no source confirms this person at this company, return all fields null.
- Do NOT echo back what you were asked to verify. Search independently.`;

/**
 * NOTE: this prompt is *deliberately* different in surface wording from the
 * person-discovery prompt. If both calls happen to converge on the same
 * person + URL, that's a much stronger signal than either alone — two
 * independent prompt phrasings are unlikely to fabricate the same fake.
 */
export function buildCrossVerifyPrompt(args: {
  companyName: string;
  domain: string | null;
  roleTargets: string[];
}): ChatMessages {
  return {
    system: CROSS_VERIFY_SYSTEM,
    user: `Who currently holds the role of ${args.roleTargets.join(" or ")} at the company ${args.companyName}${args.domain ? ` (${args.domain})` : ""}? Provide their LinkedIn URL only if you can cite a source from the public web. Return JSON only.`,
  };
}

// ─────────────────────────────────────────────────────────────────────
// 4b. Email discovery (Sonar Pro, per verified person)
// ─────────────────────────────────────────────────────────────────────

const EMAIL_DISCOVERY_SYSTEM_BASE = `You are a strict B2B contact-data researcher. Find the person's current work email address using only source-backed open-web evidence.

Output strict JSON only — no prose, no markdown fences. Schema:
{
  "email": string | null,
  "confidence": "high" | "medium" | "low",
  "sources": string[],
  "reason": string
}

Hard rules:
- Do NOT fabricate an email address outside the supplied person, company domain, and candidate list.
- Only mark a work email as high or medium confidence if a source directly supports it or a source-backed directory/profile contains the exact address.
- The email must belong to the named person, not a generic inbox, assistant, recruiter, or unrelated employee.
- Prefer the company domain given by the user. Reject free-mail domains unless the source proves it is the person's work contact.
- If the supplied last name is only an initial, search the LinkedIn URL slug and public web evidence to resolve the full public surname before deciding.
- For abbreviated names or initials, run targeted searches combining the visible name/initials, company, title keywords, and likely public author/contact sources such as conference proceedings, posters, PDFs, The Org, papers, and speaker pages.
- Ignore numeric LinkedIn slug suffixes; they are profile disambiguators, not name parts.
- If candidate addresses are provided, use them as search hypotheses only; they are not facts.`;

const EMAIL_DISCOVERY_VERIFIED_ONLY_RULES = `- If you cannot independently verify an exact address, set email=null, confidence="low", sources=[], and explain briefly in reason.
- Do not return a guessed, pattern-completed, or merely likely candidate in email.`;

const EMAIL_DISCOVERY_ALLOW_CANDIDATE_RULES = `- If candidate addresses are provided, first search for exact evidence, then rank the candidates by public evidence, company email convention, LinkedIn slug/name match, and role/person evidence.
- If you cannot independently verify an exact address but the person/domain evidence is strong, return the single most likely supplied candidate with confidence="low" instead of null. This is a low-confidence prediction, not a verified fact.
- If there is no plausible candidate and no exact evidence, set email=null, confidence="low", sources=[], and explain briefly in reason.`;

function emailDiscoverySystem(candidatePolicy: "verified-only" | "allow-candidates"): string {
  return `${EMAIL_DISCOVERY_SYSTEM_BASE}
${candidatePolicy === "allow-candidates" ? EMAIL_DISCOVERY_ALLOW_CANDIDATE_RULES : EMAIL_DISCOVERY_VERIFIED_ONLY_RULES}`;
}

export function buildEmailDiscoveryPrompt(args: {
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  companyName: string;
  companyDomain: string | null;
  linkedinUrl: string | null;
  previousIncorrectEmails?: string[];
  candidateEmails?: string[];
  candidatePolicy?: "verified-only" | "allow-candidates";
}): ChatMessages {
  const previous = args.previousIncorrectEmails?.length
    ? `\nPrevious incorrect predictions to avoid: ${args.previousIncorrectEmails.join(", ")}`
    : "";
  const candidates = args.candidateEmails?.length
    ? `\nCandidate addresses generated from common company-domain patterns: ${args.candidateEmails.join(", ")}`
    : "";
  const targetedSearches = buildTargetedEmailSearches(args);
  const searches = targetedSearches.length
    ? `\nTargeted searches to try:\n${targetedSearches.map((q) => `- ${q}`).join("\n")}`
    : "";
  return {
    system: emailDiscoverySystem(args.candidatePolicy ?? "verified-only"),
    user: `Person: ${[args.firstName, args.lastName].filter(Boolean).join(" ") || "Unknown"}
Title: ${args.title ?? "Unknown"}
Company: ${args.companyName}
Company domain: ${args.companyDomain ?? "Unknown"}
LinkedIn URL: ${args.linkedinUrl ?? "Unknown"}${previous}${candidates}${searches}

Find the exact current work email address for this person. Return JSON only.`,
  };
}

function buildTargetedEmailSearches(args: {
  firstName: string | null;
  lastName: string | null;
  companyName: string;
  title: string | null;
}): string[] {
  const firstParts = nameParts(args.firstName);
  const lastParts = nameParts(args.lastName);
  const hasInitial = [...firstParts.slice(1), ...lastParts].some((part) => part.length === 1);
  const first = firstParts[0];
  if (!first || !hasInitial) return [];

  const visibleName = [...firstParts, ...lastParts].join(" ");
  const company = args.companyName;
  const titleKeyword = firstTitleKeyword(args.title);
  return [
    `"${visibleName}" "${company}"`,
    `"${first}" "${company}" "email"`,
    `"${first}" "${company}" "PharmaSUG"`,
    titleKeyword ? `"${first}" "${company}" "${titleKeyword}"` : "",
  ].filter(Boolean);
}

function nameParts(value: string | null): string[] {
  return (value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function firstTitleKeyword(value: string | null): string {
  return (value ?? "")
    .split(/[^A-Za-z0-9]+/)
    .find((part) => part.length >= 8) ?? "";
}

// ─────────────────────────────────────────────────────────────────────
// 5. Auditor (Bedrock Sonnet, batched per N rows)
// ─────────────────────────────────────────────────────────────────────

const AUDITOR_SYSTEM = `You are a strict B2B-data auditor. You receive a batch of candidate leads, each with the evidence we collected. For each row, decide whether the row is trustworthy enough to surface to a sales-team user.

For each row return:
{
  "id": string,
  "trust": number,                          // 0..100
  "verdict": "verified" | "unverified",
  "redFlags": string[]                      // e.g. ["LinkedIn slug doesn't match name", "no source URL for any research bullet", "domain HEAD returned 404"]
}

Output strict JSON only — exactly: { "results": [ ... ] }. No prose, no fences.

Trust scoring rules:
- 90+ = LinkedIn URL cross-verified (two independent Sonar calls agreed) AND domain is reachable AND research bullets each have a source URL AND name appears in those sources.
- 70-89 = cross-verified but one minor issue (e.g. domain unreachable but other evidence is strong).
- 50-69 = single source only, or cross-verify came back "missing" but the structural evidence is OK.
- <50 = anything with red flags like name/slug mismatch, fabricated-looking research bullets, or conflicting LinkedIn URLs.

verdict='verified' iff trust >= 70 AND no critical red flag.

Critical red flags (force verdict='unverified' regardless of trust):
- LinkedIn slug obviously doesn't match the person's name (e.g. slug "jsmith" for "Robert Williams").
- All research bullets share the same source_url that isn't a real article.
- Cross-verify outcome is "conflict" — two different LinkedIn URLs returned.`;

export interface AuditorRowInput {
  id: string;
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  linkedinUrl: string | null;
  linkedinUrlAlt: string | null;
  companyName: string;
  companyDomain: string | null;
  domainVerified: boolean;
  domainVerifyStatus: number | null;
  crossVerifyOutcome: string | null;
  researchBullets: Array<{ text: string; sourceUrl: string }>;
  sources: string[];
  confidence: string | null;
}

export function buildAuditorPrompt(args: { rows: AuditorRowInput[] }): ChatMessages {
  return {
    system: AUDITOR_SYSTEM,
    user: `Audit the following ${args.rows.length} rows:\n\n${JSON.stringify(args.rows, null, 2)}\n\nReturn { "results": [...] } only.`,
  };
}

// ─────────────────────────────────────────────────────────────────────
// 6. Fit scoring (Bedrock Haiku, batched per ≤50 rows)
// ─────────────────────────────────────────────────────────────────────

const FIT_SCORING_SYSTEM = `You are an ICP-fit evaluator. For each row, score how well this person matches the user's ICP description on a 0-100 scale and produce a single-sentence rationale. Output strict JSON only: { "results": [ { "id": string, "score": number, "reason": string } ] }.

100 = exact match (correct role, correct seniority, correct company type, plus the requested signals).
75 = good fit but missing one nice-to-have signal.
50 = role and company type match but seniority is off, or the person is adjacent (e.g. a direct report rather than the named role).
<50 = wrong role or wrong company type for the ICP.`;

export interface FitScoringRowInput {
  id: string;
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  companyName: string;
  whyFit: string | null;
  researchBullets: string[];
  linkedinActivity: string | null;
}

export function buildFitScoringPrompt(args: { icp: string; rows: FitScoringRowInput[] }): ChatMessages {
  return {
    system: FIT_SCORING_SYSTEM,
    user: `ICP: ${args.icp}

Score these ${args.rows.length} rows:\n\n${JSON.stringify(args.rows, null, 2)}\n\nReturn { "results": [...] } only.`,
  };
}
