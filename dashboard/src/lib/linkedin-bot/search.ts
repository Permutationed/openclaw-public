import type { Page } from "playwright";
import { withPage } from "@/lib/linkedin-bot/playwright-driver";
import { probeForCooldown, setCooldown } from "@/lib/linkedin-bot/cooldown";
import { mutateTargets, type TargetRow } from "@/lib/campaigns/targets";

export interface SearchCandidate {
  name: string;
  profileUrl: string;
  headline?: string;
  score: number;
}

export interface SearchResult {
  ok: boolean;
  query: string;
  match: SearchCandidate | null;
  candidates: SearchCandidate[];
  note: string;
  startedAt: string;
  endedAt: string;
}

export interface SearchOpts {
  /** Person's display name to look up. */
  name: string;
  /** Optional company hint, appended to the search keywords for disambiguation. */
  companyHint?: string;
  /** F1 token-overlap threshold a candidate must beat to be auto-picked. Default 0.7. */
  threshold?: number;
  /** Random delay range for human-like pacing (ms). */
  thinkMinMs?: number;
  thinkMaxMs?: number;
}

const NAV_TIMEOUT_MS = 25_000;
const RESULT_WAIT_MS = 6_000;

/**
 * Search LinkedIn People for a name and return the best match. Uses the
 * persistent logged-in context. Returns ok=false if rate-limited (sets a
 * cooldown), if no results, or if the top score is below threshold.
 */
export async function resolveProfileFromName(opts: SearchOpts): Promise<SearchResult> {
  const startedAt = new Date().toISOString();
  const threshold = clampUnit(opts.threshold ?? 0.7);
  const query = (opts.companyHint?.trim()
    ? `${opts.name} ${opts.companyHint}`
    : opts.name
  ).trim();
  const wantedTokens = tokens(opts.name);
  let candidates: SearchCandidate[] = [];
  let match: SearchCandidate | null = null;
  let note = "";
  let ok = false;

  try {
    candidates = await withPage(async (page) => {
      page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
      const url =
        "https://www.linkedin.com/search/results/people/?keywords=" +
        encodeURIComponent(query);
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(randomDelay(opts.thinkMinMs ?? 600, opts.thinkMaxMs ?? 1500));

      const probe = await probeForCooldown(page);
      if (probe) {
        await setCooldown(probe.reason, { detail: probe.detail, durationMs: probe.durationMs });
        note = `cooldown:${probe.reason}`;
        return [];
      }
      if (/\/login|\/uas|\/authwall/i.test(page.url())) {
        note = "not logged in";
        return [];
      }

      try {
        await page.waitForSelector("a[href*='/in/']", { timeout: RESULT_WAIT_MS });
      } catch {
        // Empty results page.
      }

      const scraped = await scrapeResults(page);
      ok = true;
      note = `scraped ${scraped.length} candidate(s)`;
      return scraped;
    });
  } catch (err) {
    note = `error: ${(err as Error).message}`;
  }

  const scored = candidates
    .map((c) => ({ ...c, score: scoreName(wantedTokens, tokens(c.name)) }))
    .sort((a, b) => b.score - a.score);
  if (scored[0] && scored[0].score >= threshold) {
    match = scored[0];
  }

  return {
    ok,
    query,
    match,
    candidates: scored.slice(0, 5),
    note,
    startedAt,
    endedAt: new Date().toISOString(),
  };
}

interface ScrapedCandidate {
  name: string;
  profileUrl: string;
  headline?: string;
}

async function scrapeResults(page: Page): Promise<SearchCandidate[]> {
  const raw: ScrapedCandidate[] = await page.evaluate(() => {
    const out: ScrapedCandidate[] = [];
    const seen = new Set<string>();
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href*='/in/']"));
    for (const a of links) {
      const href = a.href.split("?")[0];
      if (!/\/in\//.test(href)) continue;
      if (seen.has(href)) continue;

      const container = a.closest("li, .reusable-search__result-container, [class*=entity-result]") as HTMLElement | null;
      const scope = container ?? (a.parentElement as HTMLElement | null);
      if (!scope) continue;

      let name = "";
      const ariaHiddenSpan = scope.querySelector<HTMLElement>("span[aria-hidden='true']");
      if (ariaHiddenSpan?.textContent?.trim()) name = ariaHiddenSpan.textContent.trim();
      if (!name) name = (a.textContent ?? "").replace(/\s+/g, " ").trim();
      name = name.replace(/^View\s+/i, "").replace(/['']s profile.*$/i, "").trim();
      if (!name) continue;

      const headlineEl =
        scope.querySelector<HTMLElement>(".entity-result__primary-subtitle") ||
        scope.querySelector<HTMLElement>("[class*=subline]") ||
        scope.querySelector<HTMLElement>("[class*=primary-subtitle]");
      const headline = headlineEl?.textContent?.trim().slice(0, 200) || undefined;

      seen.add(href);
      out.push({ name, profileUrl: href, headline });
      if (out.length >= 10) break;
    }
    return out;
  });

  return raw.map((r) => ({ ...r, score: 0 }));
}

/**
 * Token-set F1 score. 1.0 = exact. Insensitive to punctuation/case/order.
 * Penalizes candidates whose names contain extra tokens (so "Sarah Johnson"
 * doesn't match "Sarah Johnson Smith" perfectly).
 */
export function scoreName(wantedTokens: string[], gotTokens: string[]): number {
  if (wantedTokens.length === 0 || gotTokens.length === 0) return 0;
  const wantSet = new Set(wantedTokens);
  const gotSet = new Set(gotTokens);
  let hits = 0;
  for (const t of wantSet) if (gotSet.has(t)) hits += 1;
  if (hits === 0) return 0;
  const recall = hits / wantSet.size;
  const precision = hits / gotSet.size;
  return (2 * recall * precision) / (recall + precision);
}

function tokens(s: string): string[] {
  // Use Unicode `\p{L}` (any letter, any script) and `\p{N}` (any number)
  // so non-Latin names like `李雷` or `Иван Петров` produce real tokens
  // and can match against a candidate's display name. The old
  // `[^a-z0-9\s]` filter stripped every non-Latin code point and yielded
  // an empty token list for any Asian / Cyrillic / Arabic / etc. name,
  // which made `scoreName` return 0 and the resolver always reject.
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // strip combining diacritics
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function clampUnit(n: number): number {
  if (!Number.isFinite(n)) return 0.7;
  return Math.max(0, Math.min(1, n));
}

function randomDelay(min: number, max: number): number {
  return Math.floor(min + Math.random() * Math.max(1, max - min));
}

// ---------------------------------------------------------------------------
// Campaign-level resolver: walk every row that has a `name` but no
// `profile_url`, search LinkedIn, write the resolved URL + score back.
// ---------------------------------------------------------------------------

export interface ResolveCampaignOpts {
  companyHints?: Record<string, string>;
  threshold?: number;
  delayMinMs?: number;
  delayMaxMs?: number;
  maxPerRun?: number;
  signal?: AbortSignal;
}

export interface ResolveCampaignResult {
  slug: string;
  attempted: number;
  resolved: number;
  unresolved: number;
  rows: Array<{
    name: string;
    profileUrl: string | null;
    score: number;
    note: string;
  }>;
  startedAt: string;
  endedAt: string;
}

export async function resolveCampaignNames(
  slug: string,
  opts: ResolveCampaignOpts = {},
): Promise<ResolveCampaignResult> {
  const startedAt = new Date().toISOString();
  const threshold = clampUnit(opts.threshold ?? 0.7);
  const maxPerRun = Math.max(1, Math.min(opts.maxPerRun ?? 25, 100));
  const delayMin = Math.max(1000, opts.delayMinMs ?? 8_000);
  const delayMax = Math.max(delayMin, opts.delayMaxMs ?? 22_000);

  // Track row INDEX through the resolution pass so duplicate-named rows
  // each get their OWN result. Previously work items were keyed by name
  // only and `updateByName` overwrote ALL rows sharing the same display
  // name (e.g., two distinct "John Smith"s) with the SAME profile URL.
  let work: Array<{ rowIndex: number; name: string; companyHint?: string }> = [];
  await mutateTargets(slug, (current) => {
    work = [];
    for (let idx = 0; idx < current.rows.length; idx += 1) {
      const r = current.rows[idx];
      if (!r.name.trim() || r.profile_url.trim()) continue;
      if (work.length >= maxPerRun) break;
      work.push({
        rowIndex: idx,
        name: r.name.trim(),
        companyHint:
          opts.companyHints?.[r.name.trim()]?.trim() ||
          r.extra.company?.trim() ||
          undefined,
      });
    }
    return null;
  });

  const updates: Array<{
    rowIndex: number;
    name: string;
    profileUrl: string | null;
    score: number;
    note: string;
  }> = [];

  for (let i = 0; i < work.length; i += 1) {
    if (opts.signal?.aborted) break;
    const item = work[i];
    let entry = {
      rowIndex: item.rowIndex,
      name: item.name,
      profileUrl: null as string | null,
      score: 0,
      note: "",
    };
    try {
      const r = await resolveProfileFromName({
        name: item.name,
        companyHint: item.companyHint,
        threshold,
      });
      if (r.match) {
        entry = {
          rowIndex: item.rowIndex,
          name: item.name,
          profileUrl: r.match.profileUrl,
          score: r.match.score,
          note: r.note,
        };
      } else if (r.note.startsWith("cooldown:")) {
        entry = {
          rowIndex: item.rowIndex,
          name: item.name,
          profileUrl: null,
          score: 0,
          note: r.note,
        };
        updates.push(entry);
        break; // Stop the run — sender + resolver share a cooldown.
      } else {
        entry = {
          rowIndex: item.rowIndex,
          name: item.name,
          profileUrl: null,
          score: r.candidates[0]?.score ?? 0,
          note: r.note || "no match above threshold",
        };
      }
    } catch (err) {
      entry = {
        rowIndex: item.rowIndex,
        name: item.name,
        profileUrl: null,
        score: 0,
        note: `error: ${(err as Error).message}`,
      };
    }
    updates.push(entry);

    if (i < work.length - 1) {
      await sleep(randomDelay(delayMin, delayMax));
    }
  }

  await mutateTargets(slug, (current) => {
    if (updates.length === 0) return null;
    const headers = [...current.headers];
    if (!headers.includes("resolved_score")) headers.push("resolved_score");
    if (!headers.includes("resolved_at")) headers.push("resolved_at");
    if (!headers.includes("resolve_note")) headers.push("resolve_note");
    // Index updates by rowIndex — each result applies only to the specific
    // row that produced it, not to every row sharing the same name.
    const updateByIndex = new Map<number, (typeof updates)[number]>();
    for (const u of updates) updateByIndex.set(u.rowIndex, u);

    const rows: TargetRow[] = current.rows.map((r, idx) => {
      const hit = updateByIndex.get(idx);
      if (!hit) return r;
      // Defense-in-depth: also confirm the row's name still matches what
      // we resolved — if upstream concurrent edits replaced the row, skip.
      if (r.name.trim().toLowerCase() !== hit.name.trim().toLowerCase()) return r;
      const next: TargetRow = {
        ...r,
        profile_url: hit.profileUrl ? hit.profileUrl : r.profile_url,
        extra: {
          ...r.extra,
          resolved_score: hit.score.toFixed(3),
          resolved_at: new Date().toISOString(),
          resolve_note: hit.note,
        },
      };
      return next;
    });
    return { headers, rows };
  });

  const resolved = updates.filter((u) => u.profileUrl).length;
  return {
    slug,
    attempted: updates.length,
    resolved,
    unresolved: updates.length - resolved,
    rows: updates,
    startedAt,
    endedAt: new Date().toISOString(),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
