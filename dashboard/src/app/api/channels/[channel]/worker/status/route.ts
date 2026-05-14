import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { VALID_CHANNELS, type ChannelKey } from "@/lib/pacer/settings";
import { getWorkerStatus } from "@/lib/pacer/worker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function paramsChannel(
  ctx: { params: Promise<{ channel: string }> },
): Promise<ChannelKey | null> {
  const { channel } = await ctx.params;
  const c = String(channel || "").toLowerCase();
  return (VALID_CHANNELS as string[]).includes(c) ? (c as ChannelKey) : null;
}

// Read-only worker status. Auth-gated even though it's read-only — the
// payload reveals worker liveness/state and can be used to fingerprint the
// dashboard from any local process.
export const GET = withRouteAuth(async (_req: Request, ctx: { params: Promise<{ channel: string }> }) => {
  await ensureBooted();
  const channel = await paramsChannel(ctx);
  if (!channel) return NextResponse.json({ error: "unknown channel" }, { status: 404 });
  return NextResponse.json({ channel, worker: getWorkerStatus(channel) });
});
