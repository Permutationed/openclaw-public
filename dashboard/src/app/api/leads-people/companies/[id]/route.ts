/**
 * GET /api/leads-people/companies/[id]
 *
 * Returns one company plus every Person currently tracked for it. Drives the
 * right pane on the /leads page. Read-only.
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
    const company = db.getCompanyById(id);
    if (!company) {
      return NextResponse.json({ error: "company not found" }, { status: 404 });
    }
    const people = db.listPeopleForCompany(id);
    return NextResponse.json({ company, people });
  } finally {
    db.close();
  }
});
