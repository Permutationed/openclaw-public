import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { VALID_CHANNELS, readPacer, type ChannelKey } from "@/lib/pacer/settings";
import { enqueueFromLeads } from "@/lib/pacer/sources/leads";
import { generateFromPrompt } from "@/lib/pacer/sources/ai-prompt";
import { runEmailCampaignResearch } from "@/lib/pacer/sources/email-campaign";
import { assertSafeSlug } from "@/lib/email/campaigns";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// BUG_AUDIT #070: validate slug + clamp numerics + return generic public errors.
const REFRESH_CAP_MAX = 10_000;
const REFRESH_ERR_BUDGET_MAX = 1_000;
function clampNum(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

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
  const cfg = readPacer(channel);
  if (cfg.source.kind === "leads") {
    const r = await enqueueFromLeads(channel);
    return NextResponse.json({ channel, source: "leads", ...r });
  }
  if (cfg.source.kind === "ai-prompt") {
    try {
      const r = await generateFromPrompt(channel);
      return NextResponse.json({ channel, source: "ai-prompt", ...r });
    } catch (err) {
      // BUG_AUDIT #070: log details, return generic public error
      console.warn("[source/refresh] ai-prompt failed:", (err as Error).message);
      return NextResponse.json(
        { error: "ai-prompt generation failed" },
        { status: 502 },
      );
    }
  }
  if (channel === "email" && cfg.source.kind === "email-campaign") {
    const body = (await req.json().catch(() => ({}))) as {
      slug?: unknown;
      cap?: unknown;
      errorBudget?: unknown;
    };
    // BUG_AUDIT #070: validate slug shape and clamp cap/errorBudget.
    let slug: string = cfg.source.slug;
    if (typeof body.slug === "string" && body.slug.trim()) {
      try {
        assertSafeSlug(body.slug);
        slug = body.slug;
      } catch {
        return NextResponse.json({ error: "invalid slug" }, { status: 400 });
      }
    }
    const cap = body.cap === undefined ? undefined : clampNum(body.cap, 0, 0, REFRESH_CAP_MAX);
    const errorBudget = body.errorBudget === undefined
      ? undefined
      : clampNum(body.errorBudget, 0, 0, REFRESH_ERR_BUDGET_MAX);
    try {
      const r = await runEmailCampaignResearch({
        slug,
        cap,
        errorBudget,
      });
      return NextResponse.json({
        channel,
        source: "email-campaign",
        ...r,
        researched: r.succeeded,
        errors: r.failed,
      });
    } catch (err) {
      console.warn("[source/refresh] email-campaign failed:", (err as Error).message);
      return NextResponse.json(
        { error: "email-campaign refresh failed" },
        { status: 502 },
      );
    }
  }
  return NextResponse.json(
    { error: `source ${cfg.source.kind} is not refreshable from server` },
    { status: 400 },
  );
});
