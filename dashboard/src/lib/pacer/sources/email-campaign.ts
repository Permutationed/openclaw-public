import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { mutateTargets, parseTargetsCsv, readTargets, serializeTargetsCsv, campaignDir, type TargetRow } from "@/lib/campaigns/targets";
import { enqueueIfNew } from "@/lib/pacer/queue";
import { patchPacer, readPacer } from "@/lib/pacer/settings";
import { draftCampaignEmail, type CompanyContext } from "@/lib/email/campaign-draft";
import { scrapeCompanyWebsite } from "@/lib/web/scrape-website";
import { enrichDomain } from "@/lib/leads/hunter";
import { openLeadsDb } from "@/lib/leads/db";
import { env } from "@/lib/env";
import { appendEvent } from "@/server/audit";

const DEFAULT_CAP = 25;
const DEFAULT_ERROR_BUDGET = 5;
const RETRY_AFTER_HOURS = 24;

export interface CampaignDeps {
  /**
   * Enrich a target row with everything Qwen needs to personalize: company
   * domain, optional Hunter.io facts, and visible text from the company
   * website. Failures inside the enrichment (Hunter rate-limit, website 404)
   * should be absorbed and returned as a partial CompanyContext — only
   * throw for genuinely unexpected errors that should fail the row.
   */
  enrichCompany: (row: TargetRow) => Promise<CompanyContext>;
  draft: (args: {
    template: string;
    row: TargetRow;
    companyContext: CompanyContext;
  }) => Promise<{ body: string; modelId: string }>;
}

export interface ResearchOptions {
  slug: string;
  cap?: number;
  errorBudget?: number;
}

export type StoppedReason =
  | "completed"
  | "cap_reached"
  | "error_budget";

export interface ResearchResult {
  attempted: number;
  succeeded: number;
  failed: number;
  enqueued: number;
  stoppedReason: StoppedReason;
}

function domainFromEmail(email: string): string | null {
  const at = email.indexOf("@");
  if (at < 0 || at === email.length - 1) return null;
  const raw = email.slice(at + 1).trim().toLowerCase();
  return raw.replace(/^www\./, "") || null;
}

const realDeps: CampaignDeps = {
  enrichCompany: async (row) => {
    // company_url may carry a path/query (`https://acme.com/about`); strip
    // it after extraction so Hunter.io sees a bare domain. scrapeCompanyWebsite
    // re-normalizes internally, but enrichDomain does not.
    const fromUrl = row.extra.company_url
      ? domainFromEmail(`x@${row.extra.company_url.replace(/^https?:\/\//, "")}`)
      : null;
    const domain = (fromUrl ?? domainFromEmail(row.email) ?? "").replace(/[/?#].*$/, "");
    if (!domain) {
      return { domain: "", hunter: null, websiteText: "", pagesFetched: [] };
    }
    // Hunter — gracefully degrade. Open + close the leads DB per call so we
    // don't hold the file handle open when the loop runs over many rows.
    let hunter: CompanyContext["hunter"] = null;
    try {
      const dbPath = join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
      const db = openLeadsDb(dbPath);
      try {
        hunter = await enrichDomain(db, domain);
      } finally {
        db.close();
      }
    } catch {
      hunter = null;
    }
    // Website — gracefully degrade.
    const site = await scrapeCompanyWebsite(domain);
    return {
      domain,
      hunter,
      websiteText: site.ok ? site.text : "",
      pagesFetched: site.pagesFetched,
    };
  },
  draft: async ({ template, row, companyContext }) =>
    draftCampaignEmail({
      template,
      csvRow: { name: row.name, email: row.email, profile_url: row.profile_url, extra: row.extra },
      companyContext,
    }),
};

/**
 * Returns true when this row should NOT be researched again on this run.
 *
 * Skip rules:
 *   - already personalized (generated_body filled) → permanent skip
 *   - errored within the last RETRY_AFTER_HOURS → cooldown skip
 *   - missing email → nothing to send to
 */
function shouldSkip(row: TargetRow): boolean {
  const generated = (row.extra.generated_body ?? "").trim();
  if (generated) return true;
  if (!row.email.trim()) return true;
  const err = (row.extra.research_error ?? "").trim();
  const at = (row.extra.researched_at ?? "").trim();
  if (err && at) {
    const ageMs = Date.now() - new Date(at).getTime();
    if (Number.isFinite(ageMs) && ageMs < RETRY_AFTER_HOURS * 3600_000) return true;
  }
  return false;
}

function deriveSubject(body: string, slug: string, row: TargetRow): string {
  const explicit = (row.extra.subject ?? "").trim();
  if (explicit) return explicit;
  const firstLine = body.split(/\r?\n/).find((l) => l.trim());
  if (firstLine) return firstLine.slice(0, 80);
  return `Hello — ${slug}`;
}

export async function runEmailCampaignResearch(
  opts: ResearchOptions,
  deps: CampaignDeps = realDeps,
): Promise<ResearchResult> {
  const cap = Math.max(1, opts.cap ?? DEFAULT_CAP);
  const errorBudget = Math.max(1, opts.errorBudget ?? DEFAULT_ERROR_BUDGET);
  const cfg = readPacer("email");
  if (cfg.source.kind !== "email-campaign") {
    return {
      attempted: 0,
      succeeded: 0,
      failed: 0,
      enqueued: 0,
      stoppedReason: "completed",
    };
  }
  const template = cfg.source.template;

  let attempted = 0;
  let succeeded = 0;
  let failed = 0;
  let enqueued = 0;
  let consecutiveErrors = 0;
  let stoppedReason: StoppedReason = "completed";
  const pendingEnqueues: Array<{ row: TargetRow; body: string }> = [];

  // [D-28] Previously the entire enrichment loop ran INSIDE mutateTargets,
  // holding the per-file lock for the duration of N Hunter API calls + N
  // scrapes. Other readers (campaign UI, parallel research jobs) blocked
  // for minutes. Now: read once outside the lock, do enrichment lock-free,
  // and only acquire the lock for the final write. Outcomes are keyed by
  // email so the final mutate step applies them to the freshly-read CSV
  // (preserving any concurrent edits to other rows).
  const initial = await readTargets(opts.slug);
  type Outcome = { generatedBody?: string; error: string };
  const rowOutcomes = new Map<string, Outcome>();
  for (const row of initial.rows) {
    if (stoppedReason !== "completed") break;
    if (shouldSkip(row)) continue;
    if (attempted >= cap) {
      stoppedReason = "cap_reached";
      break;
    }
    attempted += 1;
    try {
      const companyContext = await deps.enrichCompany(row);
      const drafted = await deps.draft({ template, row, companyContext });
      rowOutcomes.set(row.email.toLowerCase(), {
        generatedBody: drafted.body,
        error: "",
      });
      pendingEnqueues.push({
        row: annotateRow(row, { generatedBody: drafted.body, error: "" }),
        body: drafted.body,
      });
      succeeded += 1;
      consecutiveErrors = 0;
    } catch (err) {
      rowOutcomes.set(row.email.toLowerCase(), {
        error: `failed:${(err as Error).message}`,
      });
      failed += 1;
      consecutiveErrors += 1;
    }
    if (consecutiveErrors >= errorBudget && stoppedReason === "completed") {
      stoppedReason = "error_budget";
    }
  }

  // [D-28] Apply the outcomes inside a single short mutateTargets so a
  // concurrent edit to a different row is preserved.
  await mutateTargets(opts.slug, async (current) => {
    const next: TargetRow[] = current.rows.map((row) => {
      const out = rowOutcomes.get(row.email.toLowerCase());
      if (!out) return row;
      if (out.generatedBody !== undefined) {
        return annotateRow(row, { generatedBody: out.generatedBody, error: "" });
      }
      return annotateRow(row, { error: out.error });
    });
    return { headers: current.headers, rows: next };
  });

  for (const e of pendingEnqueues) {
    const item = await enqueueIfNew("email", {
      recipient: e.row.email,
      body: e.body,
      subject: deriveSubject(e.body, opts.slug, e.row),
      sourceRef: `email-campaign:${opts.slug}:${e.row.email.toLowerCase()}`,
    });
    if (item) enqueued += 1;
  }

  await patchPacer("email", {
    source: {
      kind: "email-campaign",
      slug: opts.slug,
      template,
      lastResearchAt: new Date().toISOString(),
      lastStoppedReason: stoppedReason,
    },
  }).catch(() => undefined);

  appendEvent({
    ts: Date.now(),
    kind: "EMAIL_CAMPAIGN_RESEARCH",
    what: `slug=${opts.slug} attempted=${attempted} ok=${succeeded} fail=${failed} stopped=${stoppedReason}`,
    actor: "system",
    meta: { slug: opts.slug, attempted, succeeded, failed, enqueued, stoppedReason },
  });

  return { attempted, succeeded, failed, enqueued, stoppedReason };
}

function annotateRow(
  row: TargetRow,
  patch: { generatedBody?: string; error?: string },
): TargetRow {
  const extra = { ...row.extra };
  if (patch.generatedBody !== undefined) extra.generated_body = patch.generatedBody;
  if (patch.error !== undefined) extra.research_error = patch.error;
  extra.researched_at = new Date().toISOString();
  return { ...row, extra };
}

/**
 * Write the campaign's targets.csv. Round-trips through the parser so the
 * stored file always matches the canonical header order — this is what the
 * loop expects to read.
 */
export async function writeCampaignTargetsCsv(slug: string, csvText: string): Promise<void> {
  const dir = campaignDir(slug);
  await mkdir(dir, { recursive: true });
  const { headers, rows } = parseTargetsCsv(csvText);
  const out = serializeTargetsCsv(headers, rows);
  await writeFile(join(dir, "targets.csv"), out, "utf8");
}
