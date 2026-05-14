// dashboard/src/components/history/views/TranscriptsView.tsx
import { promises as fs } from "node:fs";
import path from "node:path";
import { env } from "@/lib/env";
import { shortId } from "@/lib/utils";
import { SessionsClient } from "@/components/sessions/SessionsClient";
import type { SessionRowData } from "@/components/sessions/SessionRow";
import type { SessionDetailData } from "@/components/sessions/SessionDetail";
import type { SessionMeta } from "@/lib/types";
import { fmtClock, fmtDate, tsMs } from "./_helpers";

const PAGE_LIMIT = 80;

async function loadSessions(): Promise<SessionMeta[]> {
  const dir = env.SESSIONS_DIR;
  const idxPath = path.join(dir, "sessions.json");
  try {
    const raw = await fs.readFile(idxPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed
        .map((s) => normalizeMeta(s))
        .filter((x): x is SessionMeta => x !== null);
    }
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.sessions)) {
        return (obj.sessions as unknown[])
          .map((s) => normalizeMeta(s))
          .filter((x): x is SessionMeta => x !== null);
      }
    }
  } catch {
    /* fallthrough */
  }
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const candidates: { name: string; mtimeMs: number }[] = [];
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (!ent.name.endsWith(".jsonl")) continue;
      try {
        const st = await fs.stat(path.join(dir, ent.name));
        candidates.push({ name: ent.name, mtimeMs: st.mtimeMs });
      } catch {
        /* skip */
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const top = candidates.slice(0, PAGE_LIMIT);
    const out: SessionMeta[] = [];
    for (const c of top) {
      const meta = await sniffJsonl(path.join(dir, c.name), c.name);
      if (meta) out.push(meta);
    }
    out.sort((a, b) => tsMs(b.updatedAt) - tsMs(a.updatedAt));
    return out;
  } catch {
    return [];
  }
}

export function dedupeSessions(sessions: SessionMeta[]): SessionMeta[] {
  // Compare on epoch ms so timezone-suffixed ISO strings sort
  // chronologically. `localeCompare` would order
  // "2024-01-01T00:00:00+05:00" before "2023-12-31T23:00:00Z" even though
  // the second is chronologically earlier — so dedupe could keep the
  // wrong row for the same id.
  const byId = new Map<string, SessionMeta>();
  for (const session of sessions) {
    const previous = byId.get(session.id);
    if (!previous || isStrictlyNewer(session, previous)) {
      byId.set(session.id, session);
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    // Tiebreaker: when updatedAt is equal (or both 0 for missing), fall
    // back to createdAt so ordering is deterministic regardless of
    // V8's stable-sort guarantee.
    const d = tsMs(b.updatedAt) - tsMs(a.updatedAt);
    return d !== 0 ? d : tsMs(b.createdAt) - tsMs(a.createdAt);
  });
}

function isStrictlyNewer(candidate: SessionMeta, current: SessionMeta): boolean {
  const cu = tsMs(candidate.updatedAt);
  const ru = tsMs(current.updatedAt);
  if (cu !== ru) return cu > ru;
  // Same updatedAt (or both missing) → compare createdAt as the tiebreaker.
  return tsMs(candidate.createdAt) > tsMs(current.createdAt);
}

export function normalizeMeta(input: unknown): SessionMeta | null {
  if (!input || typeof input !== "object") return null;
  const o = input as Record<string, unknown>;
  const id = typeof o.id === "string" ? o.id : null;
  if (!id) return null;
  // Missing timestamps used to fall back to 1970-01-01, which surfaced as a
  // real-looking ancient timestamp. Use empty strings instead so the
  // formatters render "—".
  const createdAt =
    typeof o.createdAt === "string"
      ? o.createdAt
      : typeof o.created_at === "string"
        ? o.created_at
        : "";
  const updatedAt =
    typeof o.updatedAt === "string"
      ? o.updatedAt
      : typeof o.updated_at === "string"
        ? o.updated_at
        : createdAt;
  return {
    id,
    title: typeof o.title === "string" ? o.title : undefined,
    createdAt,
    updatedAt,
    cwd: typeof o.cwd === "string" ? o.cwd : undefined,
    events: typeof o.events === "number" ? o.events : 0,
  };
}

async function sniffJsonl(filePath: string, name: string): Promise<SessionMeta | null> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return null;
  }
  let fh: Awaited<ReturnType<typeof fs.open>>;
  try {
    fh = await fs.open(filePath, "r");
  } catch {
    return null;
  }
  let firstLine = "";
  try {
    // Wrap read+close in try/finally so a mid-read I/O error doesn't leak
    // the file descriptor (FD leak under flaky/network FS would eventually
    // exhaust the process limit).
    const buf = Buffer.alloc(Math.min(8192, stat.size));
    if (buf.length > 0) {
      await fh.read(buf, 0, buf.length, 0);
      firstLine = buf.toString("utf8").split("\n")[0];
    }
  } catch {
    // fall through; the close still runs
  } finally {
    try {
      await fh.close();
    } catch {
      /* ignore */
    }
  }
  let parsed: Record<string, unknown> = {};
  try {
    if (firstLine) parsed = JSON.parse(firstLine) as Record<string, unknown>;
  } catch {
    /* skip */
  }
  const id =
    typeof parsed.sessionId === "string"
      ? parsed.sessionId
      : typeof parsed.session_id === "string"
        ? parsed.session_id
        : typeof parsed.id === "string"
          ? parsed.id
          : name.replace(/\.jsonl$/, "");
  const ts =
    typeof parsed.timestamp === "string" ? parsed.timestamp : stat.mtime.toISOString();
  const cwd = typeof parsed.cwd === "string" ? parsed.cwd : undefined;
  return { id, createdAt: ts, updatedAt: stat.mtime.toISOString(), cwd, events: 0 };
}

function buildRow(s: SessionMeta): SessionRowData {
  return {
    id: s.id,
    channel: "session",
    shortId: shortId(s.id),
    time: fmtClock(s.updatedAt),
    subject: s.title ?? s.cwd ?? s.id,
    meta: `${s.events} events · ${s.cwd ?? "—"}`,
  };
}

function buildDetail(s: SessionMeta): Omit<SessionDetailData, "turns"> {
  return {
    title: s.title ?? s.cwd ?? s.id,
    meta: {
      id: shortId(s.id),
      channel: "session",
      started: fmtDate(s.createdAt),
      duration: undefined,
      cost: undefined,
    },
    status: { label: "active", tone: "ok" },
    turnCount: s.events || undefined,
    tags: [],
  };
}

export async function TranscriptsView({
  initialSessionId,
}: {
  initialSessionId?: string;
} = {}) {
  const sessions = dedupeSessions(await loadSessions());
  const rows = sessions.map(buildRow);
  const detailMeta: Record<string, Omit<SessionDetailData, "turns">> = {};
  for (const s of sessions) {
    detailMeta[s.id] = buildDetail(s);
  }
  return (
    <SessionsClient
      sessions={rows}
      detailMeta={detailMeta}
      initialSessionId={initialSessionId}
    />
  );
}
