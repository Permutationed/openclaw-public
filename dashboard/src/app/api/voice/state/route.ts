import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { readVoiceState } from "@/lib/voice/state";
import { requireRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// [C-37] Voice state exposes huddle metadata, the active control target,
// and transcript summaries. Without an auth guard, any local process
// (LAN host, malware, browser via forged Origin) can scrape recent
// voice activity from the dashboard. Match the auth posture of every
// other GET endpoint by gating through requireRouteAuth — same-origin
// browser sessions still pass via the openclaw_session cookie.
export async function GET(req: Request) {
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const state = await readVoiceState();
  return NextResponse.json(state);
}
