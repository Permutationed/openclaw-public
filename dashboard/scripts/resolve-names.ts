#!/usr/bin/env bun
/**
 * Resolve campaign rows that have a `name` but no `profile_url` by searching
 * LinkedIn People for each. Writes the resolved URL + score back to the CSV.
 *
 * Usage:
 *   bun scripts/resolve-names.ts --slug q2-yc-founders [options]
 *
 * Options:
 *   --slug <name>          Campaign slug (required)
 *   --threshold <0..1>     Min name-match score to auto-pick. Default 0.7.
 *   --max <n>              Cap how many to attempt this run. Default 25.
 *   --delay-min <ms>       Min delay between searches. Default 8000.
 *   --delay-max <ms>       Max delay between searches. Default 22000.
 */

import { resolveCampaignNames } from "../src/lib/linkedin-bot/search";

interface Args {
  slug: string;
  threshold: number;
  maxPerRun: number;
  delayMinMs: number;
  delayMaxMs: number;
}

/**
 * Slugify with the same rules as send-linkedin.ts and reject inputs that
 * sanitize to empty (e.g. `--slug "***"`). Empty slug previously slipped
 * through and caused resolveCampaignNames to write to the campaigns root —
 * collateral pollution of unrelated slugs.
 */
function sanitizeSlug(raw: string): string | null {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return cleaned ? cleaned : null;
}

function parseArgs(): Args {
  const a = process.argv.slice(2);
  const get = (flag: string) => {
    const i = a.indexOf(flag);
    return i < 0 || i === a.length - 1 ? undefined : a[i + 1];
  };
  const rawSlug = get("--slug");
  if (!rawSlug) {
    console.error("missing --slug");
    process.exit(2);
  }
  const slug = sanitizeSlug(rawSlug);
  if (!slug) {
    console.error(`invalid --slug "${rawSlug}" (must be lowercase alphanumeric/-/_, no traversal)`);
    process.exit(2);
  }
  return {
    slug,
    threshold: clampN(Number(get("--threshold") ?? 0.7), 0, 1),
    maxPerRun: clampInt(Number(get("--max") ?? 25), 1, 100),
    delayMinMs: clampInt(Number(get("--delay-min") ?? 8000), 1000, 60_000),
    delayMaxMs: clampInt(Number(get("--delay-max") ?? 22_000), 1000, 5 * 60_000),
  };
}

function clampInt(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampN(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

async function run() {
  const args = parseArgs();
  console.log(
    `[start] resolving names for slug=${args.slug} threshold=${args.threshold} max=${args.maxPerRun}`,
  );
  const result = await resolveCampaignNames(args.slug, args);
  console.log(`[done] attempted=${result.attempted} resolved=${result.resolved} unresolved=${result.unresolved}`);
  for (const row of result.rows) {
    const status = row.profileUrl ? "✓" : "✗";
    console.log(`  ${status} ${row.name} score=${row.score.toFixed(2)} ${row.profileUrl ?? row.note}`);
  }
}

run().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
