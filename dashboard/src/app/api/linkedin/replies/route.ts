import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { pollReplies, readRepliesState } from "@/lib/linkedin-bot/replies";
import { withRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRouteAuth(async () => {
  await ensureBooted();
  const state = await readRepliesState();
  const totalThreads = Object.keys(state.lastSeenByThread).length;
  let withCampaign = 0;
  let alerted = 0;
  for (const v of Object.values(state.lastSeenByThread)) {
    if (v.slug) withCampaign += 1;
    if (v.alertedAt) alerted += 1;
  }
  return NextResponse.json({
    totalThreads,
    withCampaign,
    alerted,
    lastPollAt: state.lastPollAt ?? null,
  });
});

export const POST = withRouteAuth(async () => {
  await ensureBooted();
  const result = await pollReplies();
  // Propagate the underlying poll's success flag so callers can distinguish
  // a real successful poll from one that ran but encountered errors.
  const innerOk = (result as { ok?: boolean }).ok !== false;
  return NextResponse.json(
    { ok: innerOk, result },
    { status: innerOk ? 200 : 502 },
  );
});
