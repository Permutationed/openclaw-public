import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import { getAudit } from "@/lib/audit-log";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const RECONCILIATION_TYPES = new Set([
  "reconciliation-correct",
  "reconciliation-answer",
  "reconciliation-error",
]);

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export const GET = withRouteAuth(async (req) => {
  const url = new URL(req.url);
  const limitRaw = url.searchParams.get("limit");
  let limit = DEFAULT_LIMIT;
  if (limitRaw !== null) {
    const parsed = parseInt(limitRaw, 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
      return NextResponse.json({ ok: false, error: "limit must be a positive integer" }, { status: 400 });
    }
    limit = Math.min(parsed, MAX_LIMIT);
  }

  const all = getAudit().recent(MAX_LIMIT);
  const events = all
    .filter((e) => RECONCILIATION_TYPES.has(e.actionType))
    .slice(0, limit)
    .map((e) => ({
      id: e.id,
      ts: e.timestamp,
      actor: e.actor,
      actionType: e.actionType,
      text: e.text,
      raw: e.raw,
    }));

  return NextResponse.json({ ok: true, events });
});
