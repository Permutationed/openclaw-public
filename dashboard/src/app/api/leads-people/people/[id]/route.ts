/**
 * GET /api/leads-people/people/[id]
 *
 * Returns one Person plus their provenance trail (every per-field source row)
 * and last 30 timeline events. Drives the per-card detail view + the
 * "· source" tags rendered on each field. Read-only.
 */

import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import { openLeadsPeopleDb } from "@/lib/leads-people/db";
import { resolveLeadsDbPath } from "@/lib/leads/db-path";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export const GET = withRouteAuth<Ctx>(async (_req, ctx) => {
  const { id } = await ctx.params;
  const db = openLeadsPeopleDb(resolveLeadsDbPath());
  try {
    const person = db.getPersonById(id);
    if (!person) {
      return NextResponse.json({ error: "person not found" }, { status: 404 });
    }
    const fieldSources = db.listFieldSources(id);
    const events = db.listPersonEvents(id, { limit: 30 });
    return NextResponse.json({ person, fieldSources, events });
  } finally {
    db.close();
  }
});
