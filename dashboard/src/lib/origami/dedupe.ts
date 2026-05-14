// De-duplicate a candidate-company list before fanning out person discovery.
// Saves N redundant Sonar Pro calls when shards overlap.

import { normalizeDomain, normalizeName } from "./validate";

export interface CompanyCandidate {
  name: string;
  domain: string | null;
  whyFit: string;
  headcountEstimate?: number | null;
  sources?: string[];
}

/**
 * Merge by normalized domain (preferred) or normalized name (fallback).
 * A2.14: Key by BOTH domain and normalized name. Domainless records get
 * merged into domain records sharing the same normalized name.
 * - First occurrence wins on scalar fields (whyFit, name, headcount).
 * - Sources are union-merged in first-seen order.
 * - Output preserves first-seen order so downstream UIs render predictably.
 */
export function dedupeCompanies(input: CompanyCandidate[]): CompanyCandidate[] {
  // Two indices: one by domain, one by normalized name.
  const byDomain = new Map<string, CompanyCandidate>();
  const byName = new Map<string, CompanyCandidate>();
  const ordered: CompanyCandidate[] = [];

  for (const raw of input) {
    const normDomain = raw.domain ? normalizeDomain(raw.domain) : null;
    const normName = raw.name ? normalizeName(raw.name) : null;
    if (!normDomain && !normName) continue;

    // Try to find an existing record by domain first. Only fall back to name
    // matching when the incoming record has no domain; two different domains
    // with the same normalized company name are not safe to merge.
    let existing: CompanyCandidate | undefined;
    if (normDomain) existing = byDomain.get(normDomain);
    if (!existing && normDomain && normName) {
      const nameMatch = byName.get(normName);
      if (nameMatch && !nameMatch.domain) existing = nameMatch;
    }
    if (!existing && !normDomain && normName) existing = byName.get(normName);

    if (!existing) {
      const record: CompanyCandidate = {
        ...raw,
        domain: normDomain,
        sources: dedupePreservingOrder(raw.sources ?? []),
      };
      if (normDomain) byDomain.set(normDomain, record);
      if (normName) byName.set(normName, record);
      ordered.push(record);
      continue;
    }

    // Merge sources into existing.
    if (raw.sources?.length) {
      existing.sources = dedupePreservingOrder([...(existing.sources ?? []), ...raw.sources]);
    }
    // A2.14: Merge domainless into domain records — if existing has no domain
    // but the new one does, adopt the domain.
    if (!existing.domain && normDomain) {
      existing.domain = normDomain;
      byDomain.set(normDomain, existing);
    }
    // Ensure both indices point to the same record.
    if (normDomain && !byDomain.has(normDomain)) byDomain.set(normDomain, existing);
    if (normName && !byName.has(normName)) byName.set(normName, existing);
  }
  return ordered;
}

function dedupePreservingOrder<T>(items: T[]): T[] {
  const seen = new Set<T>();
  const out: T[] = [];
  for (const item of items) {
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}
