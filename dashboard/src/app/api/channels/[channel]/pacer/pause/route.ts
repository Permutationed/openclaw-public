import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { patchPacer, readPacer, VALID_CHANNELS, type ChannelKey } from "@/lib/pacer/settings";
import { stopWorker } from "@/lib/pacer/worker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function paramsChannel(
  ctx: { params: Promise<{ channel: string }> },
): Promise<ChannelKey | null> {
  const { channel } = await ctx.params;
  const c = String(channel || "").toLowerCase();
  return (VALID_CHANNELS as string[]).includes(c) ? (c as ChannelKey) : null;
}

export const POST = withRouteAuth(async (req: Request, ctx: { params: Promise<{ channel: string }> }) => {
  await ensureBooted();
  const channel = await paramsChannel(ctx);
  if (!channel) return NextResponse.json({ error: "unknown channel" }, { status: 404 });

  let body: { enabled?: boolean } = {};
  try {
    body = (await req.json().catch(() => ({}))) as typeof body;
  } catch {
    /* allow empty */
  }
  const current = readPacer(channel);
  const enabled = typeof body.enabled === "boolean" ? body.enabled : !current.enabled;
  const next = await patchPacer(channel, { enabled });
  if (!enabled) stopWorker(channel);
  return NextResponse.json({ channel, pacer: next });
});
