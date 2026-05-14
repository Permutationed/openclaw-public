/**
 * leads_profile_sync flow.
 *
 * Drives the per-person, per-company "Leads" surface (/leads page). Reads
 * fresh items from each enabled source (email, granola — LinkedIn + voice
 * are wired in but no-op until v2) and runs them through the Qwen merge
 * pipeline. Auditable via FlowResult; idempotent across ticks via the
 * leads_people_watermark table.
 *
 * Default cron: every 5 minutes. Enable/disable via Settings.
 */

import { openLeadsDb } from "@/lib/leads/db";
import { resolveLeadsDbPath } from "@/lib/leads/db-path";
import { openLeadsPeopleDb } from "@/lib/leads-people/db";
import { runEmailSync } from "@/lib/leads-people/sources/email";
import { runGranolaSync } from "@/lib/leads-people/sources/granola";
import type { MergeStats } from "@/lib/leads-people/qwen-merge";
import type { FlowResult, FlowStep } from "@/lib/flows/_base";

interface Args {
  /**
   * Optional list of the operator's own email addresses. Granola transcripts
   * include these as participants — we filter so the user doesn't show up in
   * their own CRM. Defaults to [owner@astraea.example] for the openclaw shipped
   * config; Settings can override.
   */
  ownEmails?: string[];
}

const DEFAULT_OWN_EMAILS = ["owner@astraea.example"];

function fmtStats(label: string, s: MergeStats): string {
  return `${label}: processed=${s.processed} created=${s.personsCreated} updated=${s.personsUpdated} changes=${s.changesLogged}`;
}

export async function leadsProfileSync(
  args: Args = {},
): Promise<FlowResult> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const ownEmails =
    args.ownEmails && args.ownEmails.length > 0
      ? args.ownEmails
      : DEFAULT_OWN_EMAILS;

  const dbPath = resolveLeadsDbPath();
  const leadsDb = openLeadsDb(dbPath);
  const peopleDb = openLeadsPeopleDb(dbPath);
  const steps: FlowStep[] = [];

  let totalChanges = 0;
  try {
    // Email source — most reliable, runs first so its watermark advances even
    // if a downstream source throws.
    const emailStart = Date.now();
    try {
      const emailStats = await runEmailSync(leadsDb, peopleDb);
      steps.push({
        label: "email sync",
        ok: true,
        ms: Date.now() - emailStart,
        detail: fmtStats("email", emailStats),
      });
      totalChanges += emailStats.changesLogged;
    } catch (err) {
      steps.push({
        label: "email sync",
        ok: false,
        ms: Date.now() - emailStart,
        error: (err as Error).message,
      });
    }

    // Granola source — best-effort, returns [] when the cache file is absent
    // so a missing Granola install doesn't fail the flow.
    const granolaStart = Date.now();
    try {
      const granolaStats = await runGranolaSync(peopleDb, { ownEmails });
      steps.push({
        label: "granola sync",
        ok: true,
        ms: Date.now() - granolaStart,
        detail: fmtStats("granola", granolaStats),
      });
      totalChanges += granolaStats.changesLogged;
    } catch (err) {
      steps.push({
        label: "granola sync",
        ok: false,
        ms: Date.now() - granolaStart,
        error: (err as Error).message,
      });
    }

    const finishedAt = new Date().toISOString();
    const ok = steps.every((s) => s.ok);
    return {
      ok,
      startedAt,
      finishedAt,
      durationMs: Date.now() - start,
      steps,
      data: { totalChangesLogged: totalChanges },
    };
  } finally {
    try {
      peopleDb.close();
    } catch {
      /* ignore */
    }
    try {
      leadsDb.close();
    } catch {
      /* ignore */
    }
  }
}
