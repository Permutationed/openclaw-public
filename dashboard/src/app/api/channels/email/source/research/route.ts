import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { requireRouteAuth } from "@/lib/route-auth";
import { readPacer } from "@/lib/pacer/settings";
import { runEmailCampaignResearch } from "@/lib/pacer/sources/email-campaign";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// BUG_AUDIT #078: clamp numeric options.
const RESEARCH_CAP_MAX = 10_000;
const RESEARCH_ERR_BUDGET_MAX = 1_000;
function clampNum(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export async function POST(req: Request) {
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const cfg = readPacer("email");
  if (cfg.source.kind !== "email-campaign") {
    return NextResponse.json(
      { error: "active source is not email-campaign — change the source first" },
      { status: 400 },
    );
  }
  const body = (await req.json().catch(() => ({}))) as { cap?: unknown; errorBudget?: unknown };
  const cap = clampNum(body.cap, 0, RESEARCH_CAP_MAX);
  const errorBudget = clampNum(body.errorBudget, 0, RESEARCH_ERR_BUDGET_MAX);
  try {
    const result = await runEmailCampaignResearch({
      slug: cfg.source.slug,
      cap,
      errorBudget,
    });
    return NextResponse.json({ slug: cfg.source.slug, ...result });
  } catch (err) {
    // BUG_AUDIT #078: log details, return generic public error
    console.warn("[email/source/research] failed:", (err as Error).message);
    return NextResponse.json(
      { error: "research failed" },
      { status: 502 },
    );
  }
}
