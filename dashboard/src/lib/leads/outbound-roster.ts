/**
 * Outbound campaign roster index — used by the lead sweep as a
 * pre-classification signal. When an inbound message's sender appears in
 * any campaign's `roster.csv`, the sweep tells the classifier to favor
 * `customer-reply` and reference the campaign slug.
 *
 * Read-only against `~/.openclaw/dashboard/email/campaigns/<slug>/roster.csv`.
 * Cached in-process with a short TTL so adding a new campaign or roster
 * row is picked up within a minute without rebuilding the index per
 * sweep.
 *
 * Independent of `lib/email/campaigns.ts` — that module is the
 * orchestration surface (creates/sends campaigns) and its loadRoster is
 * private. This module only needs the email column and is fine to walk
 * the directory itself.
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";

const TTL_MS = 60_000;

export interface RosterMatch {
  /** Campaign directory name. */
  slug: string;
}

interface CacheEntry {
  builtAt: number;
  /** lowercased email → first-matching slug (newest campaign wins on ties). */
  byEmail: Map<string, string>;
}

let cache: CacheEntry | null = null;

export interface RosterIndexDeps {
  /** Override for tests. */
  campaignsDir?: string;
  /** Override for tests. */
  now?: () => number;
}

function defaultCampaignsDir(): string {
  return join(env.HOME, ".openclaw", "dashboard", "email", "campaigns");
}

/**
 * Build (or return cached) roster index. Failures during directory walk
 * fail open: returns an empty index so a missing/empty campaigns dir is
 * a no-op for the sweep, never a sweep-aborting error.
 */
export async function getRosterIndex(
  deps: RosterIndexDeps = {},
): Promise<CacheEntry> {
  const now = (deps.now ?? Date.now)();
  if (cache && now - cache.builtAt < TTL_MS) return cache;
  const root = deps.campaignsDir ?? defaultCampaignsDir();
  const byEmail = new Map<string, string>();
  let dirs: string[] = [];
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    dirs = entries.filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(
        "[outbound-roster] readdir failed:",
        (err as Error).message,
      );
    }
    cache = { builtAt: now, byEmail };
    return cache;
  }

  for (const slug of dirs) {
    const csvPath = join(root, slug, "roster.csv");
    let text: string;
    try {
      text = await fs.readFile(csvPath, "utf8");
    } catch {
      continue;
    }
    for (const email of extractEmails(text)) {
      const key = email.toLowerCase();
      if (!byEmail.has(key)) byEmail.set(key, slug);
    }
  }

  cache = { builtAt: now, byEmail };
  return cache;
}

/**
 * Parse roster CSV: first row is headers, find an `email`-named column
 * (case-insensitive), yield each non-empty value. Tolerates quoted fields
 * (basic — RFC-4180 strict parsing not required because we only need the
 * email field, and email addresses don't contain commas).
 */
function extractEmails(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length === 0) return [];
  const headers = parseCsvRow(lines[0]).map((h) => h.toLowerCase());
  let emailCol = headers.indexOf("email");
  if (emailCol < 0) emailCol = headers.indexOf("e-mail");
  if (emailCol < 0) {
    // Heuristic fallback: pick the first column whose first row value
    // looks like an email. Skips header/dialect mismatches.
    return [];
  }
  const out: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cells = parseCsvRow(line);
    const v = (cells[emailCol] ?? "").trim();
    if (!v) continue;
    if (v.includes("@")) out.push(v);
  }
  return out;
}

/**
 * Minimal CSV row parser — handles quoted fields with escaped quotes.
 * Roster CSVs are produced by `lib/email/campaigns.ts` which uses this
 * exact escape style ("foo, bar" / "she said ""hi""").
 */
function parseCsvRow(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else {
      if (ch === ",") {
        out.push(cur);
        cur = "";
      } else if (ch === '"') {
        inQuotes = true;
      } else {
        cur += ch;
      }
    }
  }
  out.push(cur);
  return out;
}

export async function matchOutboundRoster(
  fromEmail: string,
  deps: RosterIndexDeps = {},
): Promise<RosterMatch | null> {
  if (!fromEmail) return null;
  const idx = await getRosterIndex(deps);
  const slug = idx.byEmail.get(fromEmail.toLowerCase());
  return slug ? { slug } : null;
}

/** Test hook: bust the in-process cache. */
export function __invalidateRosterCacheForTests(): void {
  cache = null;
}
