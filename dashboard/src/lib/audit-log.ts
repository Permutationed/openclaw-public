/**
 * audit-log.ts — durable session-event store, FTS5 mirror, watcher offsets.
 *
 * DEGRADED-AUDIT CONTRACT (D#13):
 *   When `new AuditLog()` throws (sqlite unavailable, read-only volume,
 *   missing FTS5, etc.) `getAudit()` installs a no-op stub and sets
 *   `globalThis.__openclawAuditDegraded = true`. A CRITICAL log line is
 *   emitted exactly once per failure boundary. Mutating routes for
 *   security-relevant events should consult `isAuditDegraded()` and either:
 *     - call `assertAuditOrFail()` to fail closed (503 + retry-after), or
 *     - render a degraded banner so the operator knows audit writes are
 *       being silently dropped until the retry path re-initializes the
 *       real `AuditLog`. Recovery clears the flag back to `false`.
 *
 *   The flag is exposed via `isAuditDegraded(): boolean` and matches the
 *   `AuditDegradedError` thrown by `assertAuditOrFail()`.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { env } from "@/lib/env";
import type { Actor, ActionType, SessionEvent } from "@/lib/types";

interface EventRow {
  id: string;
  session_id: string;
  parent_id: string | null;
  ts: string;
  actor: string;
  action_type: string;
  text: string;
  raw: string;
  ingested_at: string;
}

function rowToEvent(row: EventRow): SessionEvent {
  let raw: unknown = row.raw;
  try {
    raw = JSON.parse(row.raw);
  } catch {
    /* keep as string if not JSON */
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    parentId: row.parent_id,
    timestamp: row.ts,
    actor: row.actor as Actor,
    actionType: row.action_type as ActionType,
    text: row.text,
    raw,
  };
}

export class AuditLog implements IAuditLog {
  private db: Database.Database;
  private insertStmt: Database.Statement;
  private hasStmt: Database.Statement;
  private recentStmt: Database.Statement;
  private bySessionStmt: Database.Statement;
  private countSinceStmt: Database.Statement;
  private countByActorStmt: Database.Statement;
  private countDistinctSessionsSinceStmt!: Database.Statement;
  private recentSinceStmt: Database.Statement;
  private getOffsetStmt: Database.Statement;
  private setOffsetStmt: Database.Statement;
  private allOffsetsStmt: Database.Statement;

  constructor(dbPath: string = env.AUDIT_DB) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        parent_id TEXT,
        ts TEXT,
        actor TEXT,
        action_type TEXT,
        text TEXT,
        raw TEXT,
        ingested_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id);
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
      CREATE INDEX IF NOT EXISTS idx_events_actor ON events(actor);
      CREATE TABLE IF NOT EXISTS watcher_state (
        path TEXT PRIMARY KEY,
        offset INTEGER NOT NULL DEFAULT 0
      );
    `);

    this.insertStmt = this.db.prepare(
      `INSERT OR IGNORE INTO events
        (id, session_id, parent_id, ts, actor, action_type, text, raw, ingested_at)
       VALUES (@id, @session_id, @parent_id, @ts, @actor, @action_type, @text, @raw, @ingested_at)`,
    );
    this.hasStmt = this.db.prepare(`SELECT 1 FROM events WHERE id = ? LIMIT 1`);
    this.recentStmt = this.db.prepare(
      `SELECT * FROM events ORDER BY ts DESC LIMIT ?`,
    );
    this.bySessionStmt = this.db.prepare(
      `SELECT * FROM events WHERE session_id = ? ORDER BY ts ASC`,
    );
    this.countSinceStmt = this.db.prepare(
      `SELECT COUNT(*) AS n FROM events WHERE ts >= ?`,
    );
    this.countByActorStmt = this.db.prepare(
      `SELECT actor, COUNT(*) AS n FROM events WHERE ts >= ? GROUP BY actor`,
    );
    this.countDistinctSessionsSinceStmt = this.db.prepare(
      `SELECT COUNT(DISTINCT session_id) AS n FROM events WHERE ts >= ? AND session_id IS NOT NULL`,
    );
    this.recentSinceStmt = this.db.prepare(
      `SELECT * FROM events WHERE ts >= ? ORDER BY ts DESC LIMIT ?`,
    );
    this.getOffsetStmt = this.db.prepare(
      `SELECT offset FROM watcher_state WHERE path = ?`,
    );
    this.setOffsetStmt = this.db.prepare(
      `INSERT INTO watcher_state(path, offset) VALUES(?, ?)
       ON CONFLICT(path) DO UPDATE SET offset = excluded.offset`,
    );
    this.allOffsetsStmt = this.db.prepare(`SELECT path, offset FROM watcher_state`);

    // FTS5 mirror for fast text search. Built lazily; harmless if FTS5 isn't
    // available in this sqlite build.
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
          id UNINDEXED,
          session_id UNINDEXED,
          actor UNINDEXED,
          action_type UNINDEXED,
          ts UNINDEXED,
          text,
          content='events',
          content_rowid='rowid'
        );
        CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
          INSERT INTO events_fts(rowid, id, session_id, actor, action_type, ts, text)
          VALUES (new.rowid, new.id, new.session_id, new.actor, new.action_type, new.ts, new.text);
        END;
        CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
          INSERT INTO events_fts(events_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
        END;
        CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events BEGIN
          INSERT INTO events_fts(events_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
          INSERT INTO events_fts(rowid, id, session_id, actor, action_type, ts, text)
          VALUES (new.rowid, new.id, new.session_id, new.actor, new.action_type, new.ts, new.text);
        END;
      `);
      // Backfill any rows that predate the FTS table — but ONLY if a row count
      // mismatch actually exists. The previous unconditional LEFT JOIN scanned
      // the full events table on every constructor call (cold-start cost
      // grows with the audit-log size; on a warm DB the JOIN is wasted I/O).
      const eventCount = (this.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
      const ftsCount = (this.db.prepare("SELECT COUNT(*) AS n FROM events_fts").get() as { n: number }).n;
      if (eventCount !== ftsCount) {
        this.db.exec(`
          INSERT INTO events_fts(rowid, id, session_id, actor, action_type, ts, text)
            SELECT e.rowid, e.id, e.session_id, e.actor, e.action_type, e.ts, e.text
            FROM events e
            LEFT JOIN events_fts f ON f.rowid = e.rowid
            WHERE f.rowid IS NULL;
        `);
      }
      this.ftsAvailable = true;
    } catch (err) {
      console.warn("[audit] FTS5 init failed:", (err as Error).message);
      this.ftsAvailable = false;
    }

    if (this.ftsAvailable) {
      try {
        this.searchFtsStmt = this.db.prepare(
          `SELECT e.* FROM events_fts f JOIN events e ON e.rowid = f.rowid
           WHERE events_fts MATCH ? ORDER BY rank LIMIT ?`,
        );
      } catch (err) {
        // Prepare can still fail if the virtual table didn't actually
        // create (e.g. corrupt index, transient lock). Treat as no-FTS.
        console.warn("[audit] FTS5 prepare failed:", (err as Error).message);
        this.ftsAvailable = false;
      }
    }
    this.searchLikeStmt = this.db.prepare(
      `SELECT * FROM events WHERE text LIKE ? ESCAPE '\\' ORDER BY ts DESC LIMIT ?`,
    );
  }

  private ftsAvailable = false;
  private searchFtsStmt: Database.Statement | undefined;
  private searchLikeStmt!: Database.Statement;

  /** Hybrid full-text search; FTS5 phrase first, LIKE fallback. Hard cap query length to avoid DoS. */
  static readonly MAX_QUERY_LENGTH = 256;
  search(query: string, limit = 20): SessionEvent[] {
    const trimmedRaw = query.trim();
    if (!trimmedRaw) return [];
    const q = trimmedRaw.length > AuditLog.MAX_QUERY_LENGTH
      ? trimmedRaw.slice(0, AuditLog.MAX_QUERY_LENGTH)
      : trimmedRaw;
    const phrase = `"${q.replace(/"/g, '""')}"`;
    if (this.searchFtsStmt) {
      try {
        const rows = this.searchFtsStmt.all(phrase, limit) as EventRow[];
        if (rows.length > 0) return rows.map(rowToEvent);
      } catch {
        /* fall through to LIKE */
      }
    }
    const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    const rows = this.searchLikeStmt.all(`%${escaped}%`, limit) as EventRow[];
    return rows.map(rowToEvent);
  }

  /** Like `recent(limit)` but pre-filtered to events at-or-after `iso` so LIMIT doesn't drop earlier ones. */
  recentSince(since: string, limit: number): SessionEvent[] {
    const rows = this.recentSinceStmt.all(since, limit) as EventRow[];
    return rows.map(rowToEvent);
  }

  record(event: SessionEvent): boolean {
    const rawText =
      typeof event.raw === "string" ? event.raw : JSON.stringify(event.raw ?? null);
    // D-120: Distinguish "actual duplicate" from a silent constraint failure.
    // Pre-check existence, then INSERT OR IGNORE; if neither path returns
    // the row we know something else (rare DB constraint, disk error)
    // happened and surface it in a warn log so it's visible in forensics.
    const wasNew = !this.has(event.id);
    const info = this.insertStmt.run({
      id: event.id,
      session_id: event.sessionId,
      parent_id: event.parentId,
      ts: event.timestamp,
      actor: event.actor,
      action_type: event.actionType,
      text: event.text,
      raw: rawText,
      ingested_at: new Date().toISOString(),
    });
    if (info.changes === 0 && wasNew) {
      console.warn(
        `[audit-log] record id=${event.id} reported new pre-check but INSERT OR IGNORE produced 0 changes — possible constraint failure`,
      );
    }
    return info.changes > 0;
  }

  has(id: string): boolean {
    return this.hasStmt.get(id) !== undefined;
  }

  recent(limit: number): SessionEvent[] {
    const rows = this.recentStmt.all(limit) as EventRow[];
    return rows.map(rowToEvent);
  }

  bySession(sessionId: string): SessionEvent[] {
    const rows = this.bySessionStmt.all(sessionId) as EventRow[];
    return rows.map(rowToEvent);
  }

  countSince(iso: string): number {
    const row = this.countSinceStmt.get(iso) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  countDistinctSessionsSince(iso: string): number {
    const row = this.countDistinctSessionsSinceStmt.get(iso) as
      | { n: number }
      | undefined;
    return row?.n ?? 0;
  }

  countByActor(since: string): Record<string, number> {
    const rows = this.countByActorStmt.all(since) as Array<{ actor: string; n: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.actor] = r.n;
    return out;
  }

  getWatcherOffset(path: string): number {
    const row = this.getOffsetStmt.get(path) as { offset: number } | undefined;
    return row?.offset ?? 0;
  }

  setWatcherOffset(path: string, offset: number): void {
    this.setOffsetStmt.run(path, offset);
  }

  allWatcherOffsets(): Record<string, number> {
    const rows = this.allOffsetsStmt.all() as Array<{ path: string; offset: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.path] = r.offset;
    return out;
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __openclawAudit: IAuditLog | undefined;
  // eslint-disable-next-line no-var
  var __openclawAuditFailed: boolean | undefined;
  // D#13: degraded flag — true when the no-op stub is installed.
  // eslint-disable-next-line no-var
  var __openclawAuditDegraded: boolean | undefined;
  // eslint-disable-next-line no-var
  var __openclawAuditRetryAt: number | undefined;
  // eslint-disable-next-line no-var
  var __openclawAuditRetryDelayMs: number | undefined;
}

/** Public surface every AuditLog implementation must provide (real + no-op stub). */
export interface IAuditLog {
  record(event: SessionEvent): boolean;
  has(id: string): boolean;
  recent(limit: number): SessionEvent[];
  recentSince(since: string, limit: number): SessionEvent[];
  bySession(sessionId: string): SessionEvent[];
  countSince(iso: string): number;
  countDistinctSessionsSince(iso: string): number;
  countByActor(since: string): Record<string, number>;
  search(query: string, limit?: number): SessionEvent[];
  getWatcherOffset(path: string): number;
  setWatcherOffset(path: string, offset: number): void;
  allWatcherOffsets(): Record<string, number>;
}

/**
 * D#13: thrown by `assertAuditOrFail()` when the audit subsystem is in
 * degraded (no-op) mode. Mutating routes for security-relevant
 * operations should use `assertAuditOrFail()` early in the handler so
 * those operations cannot proceed silently with audit writes dropped.
 *
 * The degraded-audit contract: when the real `AuditLog` constructor
 * throws, `getAudit()` returns a no-op stub AND sets
 * `globalThis.__openclawAuditDegraded = true`. The recovery path (when
 * the real `AuditLog` re-initializes successfully) clears the flag back
 * to `false`. Routes that record security-relevant events should
 * consult `isAuditDegraded()` and either fail closed (use
 * `assertAuditOrFail()`) or render a degraded banner.
 */
export class AuditDegradedError extends Error {
  constructor(reason = "audit subsystem disabled") {
    super(reason);
    this.name = "AuditDegradedError";
  }
}

export function isAuditDegraded(): boolean {
  return globalThis.__openclawAuditDegraded === true;
}

export function assertAuditOrFail(): void {
  if (isAuditDegraded()) {
    throw new AuditDegradedError();
  }
}

/** No-op AuditLog used as a graceful fallback when the real one fails to initialize. */
function makeNoOpAudit(reason: string): IAuditLog {
  const stub: IAuditLog = {
    record: () => false,
    has: () => false,
    recent: () => [],
    recentSince: () => [],
    bySession: () => [],
    countSince: () => 0,
    countByActor: () => ({}),
    countDistinctSessionsSince: () => 0,
    search: () => [],
    getWatcherOffset: () => 0,
    setWatcherOffset: () => undefined,
    allWatcherOffsets: () => ({}),
  };
  // D#13: surface the failure as a CRITICAL warning AND set a global
  // degraded flag so callers (mutating routes, tests) can detect the
  // degraded state and either fail closed or render a degraded banner.
  if (!globalThis.__openclawAuditFailed) {
    console.warn(`CRITICAL: audit subsystem disabled — ${reason}`);
    globalThis.__openclawAuditFailed = true;
    globalThis.__openclawAuditDegraded = true;
  }
  return stub;
}

export function getAudit(): IAuditLog {
  if (!globalThis.__openclawAudit) {
    try {
      globalThis.__openclawAudit = new AuditLog();
    } catch (err) {
      // Fall back to a no-op shim so the dashboard stays up if sqlite/DDL
      // fails (read-only volume, missing FTS5, ...). The shim retries on
      // a backoff so a transient mount issue self-heals without a restart.
      const reason = (err as Error).message;
      globalThis.__openclawAudit = makeNoOpAudit(reason);
      globalThis.__openclawAuditRetryAt = Date.now() + 60_000;
    }
  }
  // Periodically retry init so transient failures (volume just mounted,
  // sqlite lib hot-loaded, etc.) recover. Exponential backoff (60s → 10m).
  if (
    globalThis.__openclawAuditFailed &&
    typeof globalThis.__openclawAuditRetryAt === "number" &&
    Date.now() >= globalThis.__openclawAuditRetryAt
  ) {
    try {
      const fresh = new AuditLog();
      globalThis.__openclawAudit = fresh;
      globalThis.__openclawAuditFailed = false;
      // D#13: clear the degraded flag now that we're back online.
      globalThis.__openclawAuditDegraded = false;
      globalThis.__openclawAuditRetryAt = undefined;
      globalThis.__openclawAuditRetryDelayMs = undefined;
      console.warn("[audit] re-initialized successfully after prior failure");
    } catch (err) {
      const prev = globalThis.__openclawAuditRetryDelayMs ?? 60_000;
      const next = Math.min(prev * 2, 10 * 60_000);
      globalThis.__openclawAuditRetryDelayMs = next;
      globalThis.__openclawAuditRetryAt = Date.now() + next;
      void err;
    }
  }
  return globalThis.__openclawAudit;
}
