import { NextResponse } from "next/server";
import { join } from "node:path";
import { env } from "@/lib/env";
import { openLeadsDb } from "@/lib/leads/db";
import { withRouteAuth } from "@/lib/route-auth";
import { parseFiniteInt } from "@/lib/safe-num";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// B-4: include `sending` so callers can observe rows currently in the
// pending → sending → sent transition (e.g. UI shows a spinner).
const VALID_ACTIONS = new Set(["pending", "sending", "sent", "discarded"]);

export const GET = withRouteAuth(async (req) => {
  const url = new URL(req.url);
  const actionRaw = url.searchParams.get("action");
  // validate action enum + use parseFiniteInt for limit so
  // `?limit=abc` returns a clean 400 instead of crashing SQLite with
  // a `datatype mismatch` 500.
  if (actionRaw !== null && !VALID_ACTIONS.has(actionRaw)) {
    return NextResponse.json(
      { ok: false, error: "action must be pending|sending|sent|discarded" },
      { status: 400 },
    );
  }
  const action = actionRaw as
    | "pending"
    | "sending"
    | "sent"
    | "discarded"
    | null;
  // parseFiniteInt SILENTLY falls back for non-numeric input,
  // which would mask an obviously bad request. Detect garbage explicitly
  // and return 400 so callers see the bad parameter.
  const limitRaw = url.searchParams.get("limit");
  if (limitRaw !== null && !/^-?\d+$/.test(limitRaw.trim())) {
    return NextResponse.json(
      { ok: false, error: "limit must be an integer" },
      { status: 400 },
    );
  }
  const limit = parseFiniteInt(limitRaw, 100, { min: 1, max: 500 });
  const dbPath = join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
  const db = openLeadsDb(dbPath);
  try {
    // BUG_AUDIT #058 — GET is now strictly read-only. The previous
    // recoverStaleSending() call here meant polling, prefetching, and
    // local-trusted GET requests all silently mutated `sending` rows
    // back to `pending`. Stale-send recovery is owned by an explicit
    // write path (a separate POST route can be added later if a UI
    // needs to trigger it on demand).
    const leads = db.listLeads({ action: action ?? undefined, limit });
    return NextResponse.json({ ok: true, leads });
  } finally {
    db.close();
  }
});
