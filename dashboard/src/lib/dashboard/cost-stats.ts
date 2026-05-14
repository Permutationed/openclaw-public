/**
 * cost-stats.ts
 *
 * Aggregates cost_ledger rows for the home page KPI. Uses SQLite SUM()
 * windows directly so we don't pull every row into JS, and runs all four
 * windows in a single connection.
 */
import { existsSync } from "node:fs";
import { resolveLeadsDbPath } from "@/lib/leads/db-path";

export type CostWindow = { usd: number; count: number };

const DAY = 24 * 60 * 60 * 1000;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function emptyStats() {
  const z: CostWindow = { usd: 0, count: 0 };
  return { last24h: z, last7d: z, last30d: z, total: z };
}

export function costStats() {
  const dbPath = resolveLeadsDbPath();
  if (!existsSync(dbPath)) return emptyStats();
  try {
    // Dynamic require so the module works in Next.js server builds without
    // bundling a native addon. better-sqlite3 is already a direct dependency.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const now = Date.now();
      const sumStmt = db.prepare(
        "SELECT COALESCE(SUM(cost_usd), 0) AS usd, COUNT(*) AS count FROM cost_ledger WHERE ts >= ?",
      );
      const totalStmt = db.prepare(
        "SELECT COALESCE(SUM(cost_usd), 0) AS usd, COUNT(*) AS count FROM cost_ledger",
      );
      const w = (sinceMs: number): CostWindow => {
        const r = sumStmt.get(new Date(sinceMs).toISOString()) as { usd: number; count: number };
        return { usd: round2(r.usd ?? 0), count: r.count ?? 0 };
      };
      const total = totalStmt.get() as { usd: number; count: number };
      return {
        last24h: w(now - DAY),
        last7d: w(now - 7 * DAY),
        last30d: w(now - 30 * DAY),
        total: { usd: round2(total.usd ?? 0), count: total.count ?? 0 },
      };
    } finally {
      db.close();
    }
  } catch {
    return emptyStats();
  }
}
