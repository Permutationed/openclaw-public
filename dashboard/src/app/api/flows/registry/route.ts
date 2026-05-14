import { NextResponse } from "next/server";
import { listFlows } from "@/lib/flows/registry";
import { withRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRouteAuth(async () => {
  return NextResponse.json({ flows: listFlows() });
});
