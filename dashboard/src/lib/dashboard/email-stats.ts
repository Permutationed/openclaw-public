/**
 * email-stats.ts
 *
 * "toReply" — leads in action='pending' state (from leads SQLite).
 *   inbox-reader.ts::readInbox() is async + requires a live osascript call,
 *   making it unsuitable for a fast synchronous stat helper. The pending-lead
 *   count from the DB is the correct proxy for "how many emails need a reply".
 *
 * "sent*" — reads email-outbox audit JSON files written by
 *   channels/email-audit.ts::writeEmailOutboxAudit().
 *   Each file has a `timestamp` ISO string.
 *   The audit format does NOT include a `replied` flag, so hitRatePct is
 *   always 0.
 *   // TODO(operator-console): hit-rate requires reply tracking in email-audit
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveLeadsDbPath } from "@/lib/leads/db-path";
import { emailOutboxDir } from "@/lib/dashboard/paths";

const DAY = 24 * 60 * 60 * 1000;

/** Count leads with action='pending' (awaiting reply). */
function countPendingLeads(): number {
  const dbPath = resolveLeadsDbPath();
  if (!existsSync(dbPath)) return 0;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const row = db
        .prepare(
          "SELECT COUNT(*) AS n FROM leads WHERE action = 'pending'",
        )
        .get() as { n: number };
      return row.n;
    } finally {
      db.close();
    }
  } catch {
    return 0;
  }
}

interface AuditSend {
  ts: number;
  replied?: boolean;
}

/** Read email audit files and return {ts, replied} entries. */
function loadEmailSends(): AuditSend[] {
  const dir = emailOutboxDir();
  if (!existsSync(dir)) return [];
  try {
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    const out: AuditSend[] = [];
    for (const f of files) {
      try {
        const parsed = JSON.parse(
          readFileSync(join(dir, f), "utf8"),
        ) as Record<string, unknown>;
        const timestamp =
          typeof parsed.timestamp === "string" ? parsed.timestamp : null;
        const tsMs = timestamp ? Date.parse(timestamp) : NaN;
        if (!Number.isNaN(tsMs)) {
          out.push({ ts: tsMs });
        }
      } catch {
        /* skip malformed audit file */
      }
    }
    return out;
  } catch {
    return [];
  }
}

export type EmailStats = {
  toReply: number;
  sent24h: number;
  sentTotal: number;
  hitRatePct: number;
};

export function emailStats(): EmailStats {
  const toReply = countPendingLeads();
  const sends = loadEmailSends();

  const now = Date.now();
  const sent24h = sends.filter((s) => s.ts >= now - DAY).length;
  const sentTotal = sends.length;

  // TODO(operator-console): hit-rate requires reply tracking in email-audit
  const hitRatePct = 0;

  return { toReply, sent24h, sentTotal, hitRatePct };
}
