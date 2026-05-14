import { NextResponse, type NextRequest } from "next/server";
import { promises as fs } from "node:fs";
import path from "node:path";
import { env } from "@/lib/env";
import { getAudit } from "@/lib/audit-log";
import { ensureBooted } from "@/server/boot";
import { requireRouteAuth } from "@/lib/route-auth";
import { respondError } from "@/lib/route-helpers";
import type { SessionMeta } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function normalizeMeta(input: unknown): SessionMeta | null {
  if (!input || typeof input !== "object") return null;
  const o = input as Record<string, unknown>;
  const id = typeof o.id === "string" ? o.id : null;
  if (!id) return null;
  const createdAt =
    typeof o.createdAt === "string"
      ? o.createdAt
      : typeof o.created_at === "string"
        ? o.created_at
        : new Date(0).toISOString();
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

async function sniffJsonl(
  filePath: string,
  name: string,
): Promise<SessionMeta | null> {
  try {
    const stat = await fs.stat(filePath);
    // BUG_AUDIT #056: previous version only closed the handle on the
    // happy path — any throw between open() and close() leaked the
    // descriptor. Use try/finally so the close runs unconditionally.
    const fh = await fs.open(filePath, "r");
    let firstLine: string;
    try {
      const buf = Buffer.alloc(Math.min(8192, stat.size));
      await fh.read(buf, 0, buf.length, 0);
      firstLine = buf.toString("utf8").split("\n")[0];
    } finally {
      await fh.close();
    }
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(firstLine) as Record<string, unknown>;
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
      typeof parsed.timestamp === "string"
        ? parsed.timestamp
        : stat.mtime.toISOString();
    const cwd = typeof parsed.cwd === "string" ? parsed.cwd : undefined;
    return {
      id,
      createdAt: ts,
      updatedAt: stat.mtime.toISOString(),
      cwd,
      events: 0,
    };
  } catch {
    return null;
  }
}

async function listSessions(): Promise<SessionMeta[]> {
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
    // Stat first, sort by mtime, then sniff at most the most-recent N
    // sessions. Without this, a long-running install with thousands of
    // session JSONL files would open + read every one on every request.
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
    const SCAN_CAP = 200;
    const top = candidates.slice(0, SCAN_CAP);
    const out: SessionMeta[] = [];
    for (const c of top) {
      const meta = await sniffJsonl(path.join(dir, c.name), c.name);
      if (meta) out.push(meta);
    }
    out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return out;
  } catch {
    return [];
  }
}

export async function GET(req: NextRequest) {
  // D-92: Require auth before listing session metadata. Without it, anyone
  // who can reach the dashboard could enumerate session ids and the partial
  // first-line cwd from session JSONLs.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  if (id) {
    try {
      const events = getAudit().bySession(id);
      return NextResponse.json({ id, events });
    } catch (err) {
      // BUG_AUDIT #057: previous version returned the raw audit-store
      // error (which can include sqlite path detail). Log details, send
      // a generic public message.
      console.warn(`[sessions] lookup failed for ${id}:`, (err as Error).message);
      return NextResponse.json(
        { error: "session lookup failed", id, events: [] },
        { status: 500 },
      );
    }
  }
  const sessions = await listSessions();
  return NextResponse.json(sessions);
}
