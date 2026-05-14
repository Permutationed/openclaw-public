/**
 * Brutalist-dashboard audit-event log (Phase 4.2).
 *
 * Separate from `lib/audit-log.ts` — that one mirrors openclaw session JSONL
 * files (events table, FTS5). This DB stores the dashboard's own
 * "something happened" landmarks: email send, memory write, agent run,
 * cron tick. Schema is intentionally minimal so the SSE stream + audit page
 * can render without joins.
 */

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { env } from "@/lib/env";

// [D-3] Use the validated env.HOME (which warns on implausible values like
// /var/empty) instead of calling homedir() directly. Bypassing env meant the
// audit-events DB silently wrote under a launchd-imposed bad HOME.
export function auditEventsDbPath(): string {
  return (
    process.env.OPENCLAW_AUDIT_EVENTS_DB ??
    join(env.HOME, ".openclaw", "dashboard", "audit-events.sqlite")
  );
}

let _db: Database.Database | null = null;
let _dbPath: string | null = null;
let _failed: string | null = null;
let _failedAt = 0;
let _failedPath: string | null = null;
// [D-4] Retry init after transient failure (sleep/wake, mount stale, FS gone).
// Without this, _failed pinned the audit-events log off until process restart.
const RETRY_AFTER_MS = 30_000;

type MemoryAuditRow = {
  id: number;
  ts: number;
  kind: string;
  what: string;
  actor: string;
  meta: string | null;
};

function createMemoryAuditEventsDbForTests(): Database.Database {
  const rows: MemoryAuditRow[] = [];
  return {
    pragma() {},
    exec() {},
    close() {},
    prepare(sql: string) {
      if (/INSERT INTO audit_events/i.test(sql)) {
        return {
          run(ts: number, kind: string, what: string, actor: string, meta: string | null) {
            const id = rows.length + 1;
            rows.push({ id, ts, kind, what, actor, meta });
            return { lastInsertRowid: id };
          },
        };
      }
      if (/SELECT COUNT\(\*\) AS n FROM audit_events WHERE ts >= \?/i.test(sql)) {
        return {
          get(since: number) {
            return { n: rows.filter((row) => row.ts >= since).length };
          },
        };
      }
      if (/SELECT id, ts, kind, what, actor, meta FROM audit_events/i.test(sql)) {
        return {
          all(...params: unknown[]) {
            const limit = Number(params[params.length - 2] ?? 100);
            const offset = Number(params[params.length - 1] ?? 0);
            const since = sql.includes("ts >= ?") ? Number(params[0]) : null;
            const actor = sql.includes("actor = ?")
              ? String(params[since === null ? 0 : 1])
              : null;
            return rows
              .filter((row) => since === null || row.ts >= since)
              .filter((row) => actor === null || row.actor === actor)
              .sort((a, b) => b.ts - a.ts)
              .slice(offset, offset + limit);
          },
        };
      }
      throw new Error(`unsupported memory audit SQL: ${sql}`);
    },
  } as unknown as Database.Database;
}

function closeCurrentDb(): void {
  if (_db) {
    try {
      _db.close();
    } catch {
      // best-effort close before reopening another test/runtime path
    }
  }
  _db = null;
  _dbPath = null;
}

export function getAuditEventsDb(): Database.Database | null {
  const dbPath = auditEventsDbPath();
  if (_db && _dbPath === dbPath) return _db;
  if (_db && _dbPath !== dbPath) closeCurrentDb();
  if (_failed && _failedPath === dbPath && Date.now() - _failedAt < RETRY_AFTER_MS) return null;
  try {
    if (dbPath.startsWith("memory://")) {
      const db = createMemoryAuditEventsDbForTests();
      _db = db;
      _dbPath = dbPath;
      _failed = null;
      _failedPath = null;
      _failedAt = 0;
      return db;
    }
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.pragma("journal_mode = WAL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        what TEXT NOT NULL,
        actor TEXT NOT NULL,
        meta TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_events(ts DESC);
    `);
    _db = db;
    _dbPath = dbPath;
    _failed = null;
    _failedPath = null;
    _failedAt = 0;
    return db;
  } catch (err) {
    _failed = (err as Error).message;
    _failedPath = dbPath;
    _failedAt = Date.now();
    // eslint-disable-next-line no-console
    console.warn(
      `[audit-events] disabled: ${_failed} (will retry in ${Math.round(RETRY_AFTER_MS / 1000)}s)`,
    );
    return null;
  }
}

export function __resetAuditEventsDbForTests(): void {
  closeCurrentDb();
  _failed = null;
  _failedPath = null;
  _failedAt = 0;
}
