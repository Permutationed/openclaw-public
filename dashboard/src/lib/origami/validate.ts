// Pure validators / normalizers. No I/O, no LLM calls.
// `isValidLinkedInUrl` is the gate that prevents hallucinated/fake LinkedIn
// URLs from ever reaching the database. Strict on purpose.

const LINKEDIN_RE =
  /^https:\/\/(www\.)?linkedin\.com\/in\/[a-zA-Z0-9._-]+\/?$/;

/** Strict: only canonical https://(www.)?linkedin.com/in/<slug> URLs pass. */
export function isValidLinkedInUrl(s: unknown): s is string {
  if (typeof s !== "string") return false;
  if (s.length === 0 || s.length > 256) return false;
  return LINKEDIN_RE.test(s);
}

const DOMAIN_RE = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\.?$/i;

/** True for a bare domain like example.com (or example.com. with trailing dot). */
export function isValidDomain(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const trimmed = s.trim();
  if (!trimmed) return false;
  // Reject schemes; URL-input is normalized via normalizeDomain.
  if (/^[a-z]+:\/\//i.test(trimmed)) return false;
  if (trimmed.startsWith(".")) return false;
  return DOMAIN_RE.test(trimmed);
}

export function normalizeDomain(input: string): string {
  if (!input) return "";
  let s = input.trim().toLowerCase();
  s = s.replace(/^https?:\/\//, "");
  s = s.replace(/^www\./, "");
  // Strip everything from first slash.
  const slash = s.indexOf("/");
  if (slash >= 0) s = s.slice(0, slash);
  return s;
}

const COMPANY_SUFFIX_RE =
  /[,\s]+(?:inc|incorporated|llc|llp|ltd|limited|corp|corporation|co|company|gmbh|s\.?a\.?|s\.?p\.?a\.?|plc|pte|nv|bv|kft|kg|ag|holdings?)\.?$/i;

/** Lowercase, collapse whitespace, strip common company-form suffixes (Inc, LLC, Ltd, etc). */
export function normalizeName(input: string): string {
  if (!input) return "";
  let s = input.trim().toLowerCase();
  s = s.replace(/\s+/g, " ");
  // Strip trailing punctuation runs first so "Foo, Inc." → "foo, inc."
  // then suffix regex catches it.
  s = s.replace(/[\s,.]+$/g, "");
  // Apply repeatedly because chained suffixes ("Foo Inc Ltd") still resolve.
  for (let i = 0; i < 3; i++) {
    const next = s.replace(COMPANY_SUFFIX_RE, "");
    if (next === s) break;
    s = next.replace(/[\s,.]+$/g, "");
  }
  return s;
}

/**
 * Parse Perplexity's JSON output, tolerating common "wraparound" shapes:
 * - bare JSON
 * - ```json ... ``` fences
 * - leading/trailing whitespace
 *
 * Throws with a descriptive message on parse failure so callers can decide
 * whether to retry or quarantine.
 */
export function parsePerplexityJsonOrThrow<T = unknown>(raw: unknown): T {
  if (typeof raw !== "string") {
    throw new Error(`parsePerplexityJsonOrThrow: expected string, got ${typeof raw}`);
  }
  let body = raw.trim();
  // ```json … ``` or ``` … ```
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/m.exec(body);
  if (fence) body = fence[1].trim();
  try {
    return JSON.parse(body) as T;
  } catch (err) {
    const sample = body.length > 240 ? body.slice(0, 240) + "…" : body;
    throw new Error(`parsePerplexityJsonOrThrow: invalid JSON: ${sample}`, { cause: err });
  }
}

// ─── A2.2: Runtime schema validators ─────────────────────────────────

export interface ValidationError {
  message: string;
}

/**
 * Validates that a parsed response matches the Plan (shards) shape.
 * Each shard must have `lens` (string) and `query` (string).
 */
export function validatePlanResponse(data: unknown): ValidationError | null {
  if (!data || typeof data !== "object") return { message: "plan response is not an object" };
  const obj = data as Record<string, unknown>;
  if (!Array.isArray(obj.shards)) return { message: "plan response missing 'shards' array" };
  for (let i = 0; i < obj.shards.length; i++) {
    const shard = obj.shards[i];
    if (!shard || typeof shard !== "object") return { message: `shard[${i}] is not an object` };
    const s = shard as Record<string, unknown>;
    if (typeof s.lens !== "string" || !s.lens.trim()) return { message: `shard[${i}].lens must be a non-empty string` };
    if (typeof s.query !== "string" || !s.query.trim()) return { message: `shard[${i}].query must be a non-empty string` };
  }
  return null;
}

/**
 * Validates that a parsed response matches the CompanyDiscovery shape.
 * Must have a `companies` array where each entry has `name` (string).
 */
export function validateCompanyDiscoveryResponse(data: unknown): ValidationError | null {
  if (!data || typeof data !== "object") return { message: "company discovery response is not an object" };
  const obj = data as Record<string, unknown>;
  if (!Array.isArray(obj.companies)) return { message: "company discovery response missing 'companies' array" };
  for (let i = 0; i < obj.companies.length; i++) {
    const c = obj.companies[i];
    if (!c || typeof c !== "object") return { message: `companies[${i}] is not an object` };
    const co = c as Record<string, unknown>;
    if (typeof co.name !== "string" || !co.name.trim()) return { message: `companies[${i}].name must be a non-empty string` };
  }
  return null;
}

/**
 * Validates that a parsed response matches the PersonDiscovery shape.
 * Must have a `people` array where each entry has `firstName` and `lastName` (strings).
 */
export function validatePersonDiscoveryResponse(data: unknown): ValidationError | null {
  if (!data || typeof data !== "object") return { message: "person discovery response is not an object" };
  const obj = data as Record<string, unknown>;
  // PersonDiscoveryOut is a single person, not wrapped in `people`. If the
  // response has `firstName`/`lastName` at top level, that's also valid.
  if ("firstName" in obj && "lastName" in obj) {
    if (typeof obj.firstName !== "string" && obj.firstName !== null) {
      return { message: "person response firstName must be string or null" };
    }
    if (typeof obj.lastName !== "string" && obj.lastName !== null) {
      return { message: "person response lastName must be string or null" };
    }
    return null;
  }
  if (!Array.isArray(obj.people)) return { message: "person discovery response missing 'people' array and not a single-person shape" };
  for (let i = 0; i < obj.people.length; i++) {
    const p = obj.people[i];
    if (!p || typeof p !== "object") return { message: `people[${i}] is not an object` };
    const person = p as Record<string, unknown>;
    if (typeof person.firstName !== "string") return { message: `people[${i}].firstName must be a string` };
    if (typeof person.lastName !== "string") return { message: `people[${i}].lastName must be a string` };
  }
  return null;
}
