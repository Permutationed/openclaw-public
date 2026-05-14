import { join } from "node:path";
import { env } from "@/lib/env";

/**
 * Canonical leads.sqlite path. Honors LEADS_DB_PATH env override (used by
 * tests + alt configs); falls back to the dashboard's per-user location.
 *
 * Centralized here so callers (chat route ledger writes, dashboard stat
 * helpers, email-lead-sweep, draft route) don't drift.
 */
export function resolveLeadsDbPath(): string {
  return (
    process.env.LEADS_DB_PATH ??
    join(env.HOME, ".openclaw", "dashboard", "leads.sqlite")
  );
}
