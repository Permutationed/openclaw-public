export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { requireRouteAuth } from "@/lib/route-auth";
import { appendEvent, listEvents } from "@/server/audit";
import type { AuditActor } from "@/server/audit";
import { parseFiniteInt } from "@/lib/safe-num";
import { boundedJsonBody } from "@/lib/route-helpers";

// BUG_AUDIT #008: 512KB envelope on the inbound body. Audit events
// can carry richer meta blobs than other routes (the per-meta cap
// of MAX_META_BYTES still applies INSIDE this envelope). Without
// the envelope, a single oversized POST could buffer arbitrary
// memory before the per-field caps below ran.
const MAX_AUDIT_BODY = 512 * 1024;

export async function GET(req: Request) {
  const auth = requireRouteAuth(req);
  if (!auth.ok) return auth.response;
  const url = new URL(req.url);
  const limit = parseFiniteInt(url.searchParams.get("limit"), 100, {
    min: 1,
    max: 1000,
  });
  const sinceRaw = url.searchParams.get("since");
  const sinceParsed = sinceRaw ? parseFiniteInt(sinceRaw, NaN, { min: 0 }) : NaN;
  const since = Number.isFinite(sinceParsed) ? sinceParsed : undefined;
  const actor = url.searchParams.get("actor") as AuditActor | null;
  const events = listEvents({
    limit,
    since,
    actor: actor ?? undefined,
  });
  return NextResponse.json({ events });
}

// D-85: Cap caller-supplied meta JSON size so an authenticated caller
// can't grow the audit DB unboundedly with one giant event.
const MAX_META_BYTES = 8 * 1024;
// D-87: Reserve perm.* kind prefix to internal callers (permission-watcher).
// A public POST that synthesizes kind="perm.user-allow" pollutes ground-truth
// permission audit. Reject the prefix from the public endpoint.
const RESERVED_KIND_PREFIXES = ["perm."];
// BUG_AUDIT #063: cap kind/what string lengths and bound the accepted
// timestamp window. Without these, a caller could push a multi-MB
// `what` payload (DB bloat) or backdate / forward-date events to make
// audit search return stale-looking entries.
const MAX_KIND_LEN = 128;
const MAX_WHAT_LEN = 4 * 1024;
const TS_BACK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // 7 days back
const TS_FORWARD_WINDOW_MS = 5 * 60 * 1000; // 5 min forward (clock skew)

export async function POST(req: Request) {
  const auth = requireRouteAuth(req);
  if (!auth.ok) return auth.response;
  const parsed = await boundedJsonBody<unknown>(req, MAX_AUDIT_BODY);
  if (!parsed.ok) {
    return NextResponse.json(
      { error: parsed.error },
      { status: parsed.status },
    );
  }
  const body = parsed.body;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "expected object" }, { status: 400 });
  }
  const b = body as Record<string, unknown>;
  const kind = typeof b.kind === "string" ? b.kind : null;
  const what = typeof b.what === "string" ? b.what : null;
  const ALLOWED_ACTORS: ReadonlySet<AuditActor> = new Set([
    "claw",
    "user",
    "cron",
    "system",
  ]);
  const actorRaw = typeof b.actor === "string" ? b.actor : null;
  const actor =
    actorRaw && ALLOWED_ACTORS.has(actorRaw as AuditActor)
      ? (actorRaw as AuditActor)
      : null;
  if (!kind || !what || !actor) {
    return NextResponse.json(
      { error: "kind, what, actor required (actor must be one of claw/user/cron/system)" },
      { status: 400 },
    );
  }
  // BUG_AUDIT #063: bound caller-supplied string lengths.
  if (kind.length > MAX_KIND_LEN) {
    return NextResponse.json(
      { error: `kind too long (max ${MAX_KIND_LEN})` },
      { status: 400 },
    );
  }
  if (what.length > MAX_WHAT_LEN) {
    return NextResponse.json(
      { error: `what too long (max ${MAX_WHAT_LEN})` },
      { status: 413 },
    );
  }
  if (RESERVED_KIND_PREFIXES.some((p) => kind.startsWith(p))) {
    return NextResponse.json(
      { error: `kind prefix '${kind.split(".")[0]}.' is reserved for internal callers` },
      { status: 400 },
    );
  }
  const meta =
    b.meta && typeof b.meta === "object" && !Array.isArray(b.meta)
      ? (b.meta as Record<string, unknown>)
      : undefined;
  if (meta) {
    let size = 0;
    try {
      size = Buffer.byteLength(JSON.stringify(meta), "utf8");
    } catch {
      return NextResponse.json(
        { error: "meta is not JSON-serializable" },
        { status: 400 },
      );
    }
    if (size > MAX_META_BYTES) {
      return NextResponse.json(
        { error: `meta exceeds ${MAX_META_BYTES} bytes` },
        { status: 413 },
      );
    }
  }
  // BUG_AUDIT #063: only accept ts within a bounded window so callers
  // can't backdate or future-date events out of the audit search range.
  const now = Date.now();
  let ts: number = now;
  if (typeof b.ts === "number" && Number.isFinite(b.ts)) {
    if (b.ts < now - TS_BACK_WINDOW_MS || b.ts > now + TS_FORWARD_WINDOW_MS) {
      return NextResponse.json(
        {
          error: `ts outside accepted window (now-${TS_BACK_WINDOW_MS}ms .. now+${TS_FORWARD_WINDOW_MS}ms)`,
        },
        { status: 400 },
      );
    }
    ts = b.ts;
  }
  const stored = appendEvent({
    ts,
    kind,
    what,
    actor,
    meta,
  });
  if (!stored) {
    return NextResponse.json({ error: "audit-events disabled" }, { status: 503 });
  }
  return NextResponse.json({ ok: true, event: stored });
}
