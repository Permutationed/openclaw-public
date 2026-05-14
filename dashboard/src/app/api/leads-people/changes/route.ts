/**
 * GET /api/leads-people/changes?companyId=&personId=&limit=
 *
 * Returns the profile-change log — every Qwen-applied edit (title updated,
 * phone added, etc.) in reverse chronological order. Powers the
 * "Recent profile changes" strip in the /leads UI. Read-only.
 */

import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import { openLeadsPeopleDb } from "@/lib/leads-people/db";
import { resolveLeadsDbPath } from "@/lib/leads/db-path";
import { parseFiniteInt } from "@/lib/safe-num";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

export const GET = withRouteAuth(async (req) => {
  const url = new URL(req.url);
  const companyId = url.searchParams.get("companyId") ?? undefined;
  const personId = url.searchParams.get("personId") ?? undefined;
  const limit = parseFiniteInt(url.searchParams.get("limit"), DEFAULT_LIMIT, {
    min: 1,
    max: MAX_LIMIT,
  });

  const db = openLeadsPeopleDb(resolveLeadsDbPath());
  try {
    const changes = db.listProfileChanges({
      companyId,
      personId,
      limit,
    });
    return NextResponse.json({ changes });
  } finally {
    db.close();
  }
});
