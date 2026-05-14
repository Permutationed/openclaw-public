import { NextResponse } from "next/server";
import { requireRouteAuth } from "@/lib/route-auth";
import {
  generateAndAppendDrafts,
  pollAndImportLikes,
} from "@/lib/x-likes/flows";
import { clampN } from "@/lib/x-likes/h100-client";
import { parseFiniteInt } from "@/lib/safe-num";
import {
  principalKeyFromRequest,
  rateLimitTake,
  rateLimitResponse,
} from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Manual triggers for the two scheduled flows. Hard caps on `n` and
 * `maxScrolls` keep a malicious or mistyped request from fanning out
 * to thousands of H100 calls or scrolling forever.
 */

const MAX_SCROLLS_CAP = 1000;
const SENTINEL = Number.NEGATIVE_INFINITY;

interface RunBody {
  action?: string;
  fullScan?: boolean;
  maxScrolls?: number;
  n?: number;
  force?: boolean;
}

function normalizeAction(action: string | undefined): string | undefined {
  if (action === "scrape") return "poll-likes";
  if (action === "generate") return "generate-drafts";
  return action;
}

/** Returns undefined for missing/non-numeric input; clamps valid range. */
function clampScrolls(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const v = parseFiniteInt(value, SENTINEL, { min: 1, max: MAX_SCROLLS_CAP });
  return v === SENTINEL ? undefined : v;
}

export async function POST(req: Request) {
  // Browser-driven (VoiceSection "Scrape likes" / "Generate now" buttons):
  // same-origin Origin is the right CSRF defense.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  // BUG_AUDIT #012: this route fans out to Playwright scrapes + H100
  // calls. Without a rate limit, a double-click or runaway loop could
  // spawn many overlapping subprocesses against the same vendor account,
  // burning credit and blowing past the per-flow concurrency contract.
  // 2 invocations / 60s per principal is generous for human use and
  // closes the practical exposure. (TODO #012 follow-up: add a
  // per-action singleflight to dedupe truly simultaneous double-clicks.)
  const rlKey = `x-likes-run:${principalKeyFromRequest(req)}`;
  const rl = rateLimitTake(rlKey, { limit: 2, windowMs: 60_000 });
  if (!rl.ok) return rateLimitResponse(rl.retryAfterSec);
  const body = (await req.json().catch(() => ({}))) as RunBody;
  const action = normalizeAction(body.action);

  if (action === "poll-likes") {
    const result = await pollAndImportLikes({
      fullScan: Boolean(body.fullScan),
      maxScrolls: clampScrolls(body.maxScrolls),
    });
    // BUG_AUDIT #081: previously the route returned HTTP 200 even when
    // the underlying flow returned ok:false. Surface the failure as a
    // proper status code so callers (including monitoring) see it.
    return NextResponse.json(
      {
        ok: result.ok,
        imported: result.data?.imported ?? 0,
        scraped: result.data?.scraped ?? 0,
        result,
      },
      { status: result.ok ? 200 : 502 },
    );
  }

  if (action === "generate-drafts") {
    const result = await generateAndAppendDrafts({
      n: body.n === undefined ? undefined : clampN(body.n),
      force: Boolean(body.force),
    });
    return NextResponse.json(
      {
        ok: result.ok,
        generated: result.data?.kept ?? 0,
        result,
      },
      { status: result.ok ? 200 : 502 },
    );
  }

  return NextResponse.json(
    { ok: false, error: "unknown action (use 'poll-likes'/'scrape' or 'generate-drafts'/'generate')" },
    { status: 400 },
  );
}
