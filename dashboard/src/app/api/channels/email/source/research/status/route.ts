import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { requireRouteAuth } from "@/lib/route-auth";
import { readPacer } from "@/lib/pacer/settings";
import { readTargets } from "@/lib/campaigns/targets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const cfg = readPacer("email");
  if (cfg.source.kind !== "email-campaign") {
    return NextResponse.json({
      active: false,
      slug: null,
      counts: { total: 0, researched: 0, pending: 0, errored: 0 },
    });
  }
  const targets = await readTargets(cfg.source.slug);
  let researched = 0;
  let errored = 0;
  for (const row of targets.rows) {
    if ((row.extra.generated_body ?? "").trim()) researched += 1;
    else if ((row.extra.research_error ?? "").trim()) errored += 1;
  }
  const pending = Math.max(0, targets.count - researched - errored);
  return NextResponse.json({
    active: true,
    slug: cfg.source.slug,
    lastResearchAt: cfg.source.lastResearchAt ?? null,
    lastStoppedReason: cfg.source.lastStoppedReason ?? null,
    counts: { total: targets.count, researched, pending, errored },
  });
}
