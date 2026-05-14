/**
 * GET /api/leads-people/companies
 *
 * Lists every tracked company with its person count + last-activity stamp.
 * Drives the left rail on the /leads page. Read-only.
 */

import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import { openLeadsPeopleDb } from "@/lib/leads-people/db";
import { resolveLeadsDbPath } from "@/lib/leads/db-path";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRouteAuth(async () => {
  const db = openLeadsPeopleDb(resolveLeadsDbPath());
  try {
    const companies = db.listCompaniesWithPersonCount();
    return NextResponse.json({ companies });
  } finally {
    db.close();
  }
});
