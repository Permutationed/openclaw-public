import type { LeadsDb } from "./db";

const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
// Negative cache TTL (default 1h): how long to suppress retries after a
// 429/5xx/network failure for the same domain. Without this, a single
// hunter outage triggers a request storm that pounds the API and burns
// our rate-limit allowance until the cache layer naturally expires.
const NEGATIVE_CACHE_TTL_MS = 60 * 60 * 1000;
const NEGATIVE_MARKER = { __openclawHunterNegative: true } as const;

export interface HunterEnrichment {
  organization: string;
  industry?: string;
  headcount?: string;
  companyType?: string;
  country?: string;
}

export function parseHunterResponse(raw: unknown): HunterEnrichment | null {
  if (!raw || typeof raw !== "object") return null;
  const data = (raw as { data?: { organization?: string; industry?: string; headcount?: string; company_type?: string; country?: string } }).data;
  if (!data || !data.organization) return null;
  return {
    organization: data.organization,
    industry: data.industry,
    headcount: data.headcount,
    companyType: data.company_type,
    country: data.country,
  };
}

type Fetcher = (url: string, init?: RequestInit) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

export interface EnrichOpts {
  apiKey?: string;
  fetcher?: Fetcher;
  timeoutMs?: number;
}

function isNegativeMarker(payload: unknown): boolean {
  return (
    !!payload &&
    typeof payload === "object" &&
    (payload as { __openclawHunterNegative?: unknown }).__openclawHunterNegative === true
  );
}

export async function enrichDomain(
  db: LeadsDb,
  domain: string,
  opts: EnrichOpts = {},
): Promise<HunterEnrichment | null> {
  const d = domain.toLowerCase();
  if (!d) return null;
  const cached = db.getHunterCache(d);
  if (cached) {
    const age = Date.now() - new Date(cached.cachedAt).getTime();
    if (isNegativeMarker(cached.payload)) {
      // Suppress retry while the negative cache is fresh. Once it expires
      // we fall through and try the API again.
      if (age < NEGATIVE_CACHE_TTL_MS) return null;
    } else if (age < CACHE_TTL_MS) {
      return cached.payload as HunterEnrichment;
    }
  }
  const apiKey = opts.apiKey ?? process.env.HUNTER_API_KEY;
  if (!apiKey) return null;
  const fetcher: Fetcher = opts.fetcher ?? ((u, init) => fetch(u, init));
  const url = `https://api.hunter.io/v2/domain-search?domain=${encodeURIComponent(d)}&api_key=${encodeURIComponent(apiKey)}`;
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 8000);
  try {
    const res = await fetcher(url, { signal: ctrl.signal });
    if (!res.ok) {
      // Persist a short-TTL negative marker for 4xx/5xx so we don't hammer the API during outages.
      db.setHunterCache(d, NEGATIVE_MARKER);
      return null;
    }
    const json = await res.json();
    const parsed = parseHunterResponse(json);
    if (parsed) {
      db.setHunterCache(d, parsed);
    } else {
      // No usable data — also cache negatively so we don't re-poll for
      // domains hunter has nothing for.
      db.setHunterCache(d, NEGATIVE_MARKER);
    }
    return parsed;
  } catch {
    db.setHunterCache(d, NEGATIVE_MARKER);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
