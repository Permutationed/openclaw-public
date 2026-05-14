import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import { readState, writeState } from "@/lib/reconciliation/state";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRouteAuth(async () => {
  const state = await readState();
  return NextResponse.json({ enabled: state.enabled });
});

export const POST = withRouteAuth(async (req) => {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "invalid JSON body" }, { status: 400 });
  }
  if (
    typeof body !== "object" ||
    body === null ||
    !("enabled" in body) ||
    typeof (body as Record<string, unknown>).enabled !== "boolean"
  ) {
    return NextResponse.json(
      { ok: false, error: "body must be { enabled: boolean }" },
      { status: 400 },
    );
  }
  const { enabled } = body as { enabled: boolean };
  const state = await readState();
  const next = { ...state, enabled };
  await writeState(next);
  return NextResponse.json({ ok: true, enabled });
});
