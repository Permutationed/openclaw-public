import { NextResponse, type NextRequest } from "next/server";
import { ensureBooted } from "@/server/boot";
import { spawnGbrain, parseStats } from "@/lib/gbrain";
import { requireRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  // KG stats exposed without auth.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const r = await spawnGbrain(["stats"], { timeoutMs: 5_000 });
  if (r.code !== 0) {
    return NextResponse.json(
      { error: r.stderr || `gbrain stats exited ${r.code}` },
      { status: 502 },
    );
  }
  return NextResponse.json(parseStats(r.stdout));
}
