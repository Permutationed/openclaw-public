import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import {
  readPacer,
  writePacer,
  patchPacer,
  VALID_CHANNELS,
  type ChannelKey,
  type PacerConfig,
} from "@/lib/pacer/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function paramsChannel(
  ctx: { params: Promise<{ channel: string }> },
): Promise<ChannelKey | null> {
  const { channel } = await ctx.params;
  const c = String(channel || "").toLowerCase();
  return (VALID_CHANNELS as string[]).includes(c) ? (c as ChannelKey) : null;
}

export const GET = withRouteAuth(async (_req: Request, ctx: { params: Promise<{ channel: string }> }) => {
  await ensureBooted();
  const channel = await paramsChannel(ctx);
  if (!channel) return NextResponse.json({ error: "unknown channel" }, { status: 404 });
  return NextResponse.json({ channel, pacer: readPacer(channel) });
});

// BUG_AUDIT #009: cap pacer JSON bodies and require a structural-shape
// gate before handing the value to writePacer/patchPacer. The downstream
// `normalize()` already clamps numeric fields, but a non-object body
// (string, array, number) used to slip through the `as PacerConfig`
// cast and surface as a confusing internal error.
const MAX_PACER_BYTES = 64 * 1024;
function isPacerLike(x: unknown): x is Partial<PacerConfig> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

export const POST = withRouteAuth(async (req: Request, ctx: { params: Promise<{ channel: string }> }) => {
  await ensureBooted();
  const channel = await paramsChannel(ctx);
  if (!channel) return NextResponse.json({ error: "unknown channel" }, { status: 404 });
  const { boundedJsonBody } = await import("@/lib/route-helpers");
  const parsed = await boundedJsonBody(req, MAX_PACER_BYTES, isPacerLike);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  const next = await writePacer(channel, parsed.body as PacerConfig);
  return NextResponse.json({ channel, pacer: next });
});

export const PATCH = withRouteAuth(async (req: Request, ctx: { params: Promise<{ channel: string }> }) => {
  await ensureBooted();
  const channel = await paramsChannel(ctx);
  if (!channel) return NextResponse.json({ error: "unknown channel" }, { status: 404 });
  const { boundedJsonBody } = await import("@/lib/route-helpers");
  const parsed = await boundedJsonBody(req, MAX_PACER_BYTES, isPacerLike);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  const next = await patchPacer(channel, parsed.body);
  return NextResponse.json({ channel, pacer: next });
});
