/** Audit-event helper. Append landmark events; SSE handler subscribes per connection. */

import { getAuditEventsDb } from "./db/audit.db";

export type AuditActor = "claw" | "user" | "cron" | "system";

export type AuditEvent = {
  id?: number;
  ts: number; // epoch ms
  kind: string; // "EMAIL_SEND", "MEMORY_WRITE", etc.
  what: string; // human-readable
  actor: AuditActor;
  meta?: Record<string, unknown>;
};

type DbRow = {
  id: number;
  ts: number;
  kind: string;
  what: string;
  actor: string;
  meta: string | null;
};

function rowToEvent(r: DbRow): AuditEvent {
  let meta: Record<string, unknown> | undefined;
  if (r.meta) {
    try {
      meta = JSON.parse(r.meta) as Record<string, unknown>;
    } catch {
      // ignore malformed meta
    }
  }
  return {
    id: r.id,
    ts: r.ts,
    kind: r.kind,
    what: r.what,
    actor: r.actor as AuditActor,
    meta,
  };
}

// BUG_AUDIT #043: track dropped events so /api/health (Plan C) can surface
// audit degradation without callers needing to check the null return value.
let _dropCount = 0;
let _lastDropAt = 0;

/**
 * Returns the count of events dropped since process start and the epoch-ms
 * timestamp of the most recent drop.
 *
 * Wired to /api/health by Plan C. Added here so Plan B can close BUG_AUDIT #043.
 */
export function getAuditDropStats(): { dropCount: number; lastDropAt: number } {
  return { dropCount: _dropCount, lastDropAt: _lastDropAt };
}

function recordDrop(e: Omit<AuditEvent, "id">): void {
  _dropCount += 1;
  _lastDropAt = Date.now();
  // eslint-disable-next-line no-console
  console.warn(`[audit-events] dropped event kind=${e.kind} actor=${e.actor} (degraded DB)`);
}

export function appendEvent(e: Omit<AuditEvent, "id">): AuditEvent | null {
  const db = getAuditEventsDb();
  if (!db) {
    recordDrop(e);
    return null;
  }
  try {
    const stmt = db.prepare(
      `INSERT INTO audit_events (ts, kind, what, actor, meta) VALUES (?, ?, ?, ?, ?)`,
    );
    const info = stmt.run(
      e.ts,
      e.kind,
      e.what,
      e.actor,
      e.meta ? JSON.stringify(e.meta) : null,
    );
    const stored: AuditEvent = { ...e, id: Number(info.lastInsertRowid) };
    for (const cb of subscribers) {
      try {
        cb(stored);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn("[audit-events] subscriber threw:", err);
      }
    }
    return stored;
  } catch (err) {
    // Any DB write failure (disk full, corrupt, locked) → record as a drop
    recordDrop(e);
    // eslint-disable-next-line no-console
    console.warn("[audit-events] write failed:", (err as Error).message);
    return null;
  }
}

export type ListOpts = {
  since?: number;
  limit?: number;
  /** BUG-A3-19: pagination support so the export route can stream chunks. */
  offset?: number;
  actor?: AuditActor;
};

export function listEvents(opts: ListOpts = {}): AuditEvent[] {
  const db = getAuditEventsDb();
  if (!db) return [];
  const limit = opts.limit ?? 100;
  const offset = typeof opts.offset === "number" && opts.offset > 0 ? opts.offset : 0;
  const where: string[] = [];
  const params: unknown[] = [];
  if (typeof opts.since === "number") {
    where.push("ts >= ?");
    params.push(opts.since);
  }
  if (opts.actor) {
    where.push("actor = ?");
    params.push(opts.actor);
  }
  // when the caller is paginating (offset > 0), do
  // NOT apply the seed-event filter. Filtering after LIMIT/OFFSET caused
  // each page to return fewer than `limit` rows even when more existed,
  // and the export loop's "short page = end" heuristic truncated the
  // export. Pagination implies the caller wants exact byte-for-byte
  // pages; the legacy-seed suppression is for the dashboard's default
  // top-N read (offset === 0).
  const sql = `SELECT id, ts, kind, what, actor, meta FROM audit_events ${
    where.length ? "WHERE " + where.join(" AND ") : ""
  } ORDER BY ts DESC LIMIT ? OFFSET ?`;
  params.push(limit, offset);
  const rows = db.prepare(sql).all(...params) as DbRow[];
  return rows.map(rowToEvent);
}

export function countToday(): number {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return countSince(start.getTime());
}

/**
 * BUG_AUDIT #128 — exact `COUNT(*)` since the given epoch ms. Replaces the
 * prior `listEvents({ since, limit: 10_000 }).length` call which silently
 * capped the count at 10,000 rows AND materialized every row in memory.
 * Exported so other call sites can opt into the same exact count.
 */
export function countSince(sinceMs: number): number {
  const db = getAuditEventsDb();
  if (!db) return 0;
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE ts >= ?`)
    .get(sinceMs) as { n: number } | undefined;
  return row?.n ?? 0;
}

// ---- pub/sub for SSE ----------------------------------------------------

type Subscriber = (e: AuditEvent) => void;
const subscribers = new Set<Subscriber>();

export function subscribe(cb: Subscriber): () => void {
  subscribers.add(cb);
  return () => {
    subscribers.delete(cb);
  };
}

