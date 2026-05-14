import { NextResponse } from "next/server";
import { requireRouteAuth } from "@/lib/route-auth";
import { runRepliesFlow } from "@/lib/x/replies-flow";
import {
  principalKeyFromRequest,
  rateLimitTake,
  rateLimitResponse,
} from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_ACTIONS = ["scrape"] as const;
type MentionsAction = (typeof ALLOWED_ACTIONS)[number];

interface MentionsBody {
  action?: string;
}

function isAllowedAction(value: unknown): value is MentionsAction {
  return typeof value === "string" && (ALLOWED_ACTIONS as readonly string[]).includes(value);
}

export async function POST(req: Request) {
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;

  // BUG_AUDIT #012: runRepliesFlow drives Playwright + H100 suggestion
  // generation. Without a rate limit, a double-click or runaway loop
  // could fan out to overlapping vendor calls. 2 invocations / 60s per
  // principal closes the practical exposure. (TODO #012 follow-up:
  // add a singleflight to dedupe truly simultaneous double-clicks.)
  const rlKey = `mentions:${principalKeyFromRequest(req)}`;
  const rl = rateLimitTake(rlKey, { limit: 2, windowMs: 60_000 });
  if (!rl.ok) return rateLimitResponse(rl.retryAfterSec);

  const body = (await req.json().catch(() => ({}))) as MentionsBody;

  if (!isAllowedAction(body.action)) {
    return NextResponse.json(
      {
        ok: false,
        error: `action must be one of: ${ALLOWED_ACTIONS.join(", ")}`,
      },
      { status: 400 },
    );
  }

  // "scrape" runs the full mentions→suggestions pipeline (NOT just
  // scrapeMentions) so the UI sees newly-generated suggestions on return.
  const result = await runRepliesFlow();
  if (!result.ok) {
    // M21 fix: don't return 200 with `ok: false`. The pipeline failure here
    // is downstream (X scrape / suggestion-generation hitting a vendor or
    // browser-automation error), so 502 maps it correctly — the dashboard is
    // working, the upstream isn't.
    return NextResponse.json({ ok: false, error: result.error }, { status: 502 });
  }
  return NextResponse.json({ ok: true, data: result.data });
}
