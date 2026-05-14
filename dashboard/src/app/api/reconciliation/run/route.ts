import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import { runCycle } from "@/lib/reconciliation/daemon";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withRouteAuth(async () => {
  try {
    const result = await runCycle();
    return NextResponse.json({ ok: true, result });
  } catch (err) {
    const error = (err as Error).message;
    return NextResponse.json({ ok: false, error }, { status: 500 });
  }
});
