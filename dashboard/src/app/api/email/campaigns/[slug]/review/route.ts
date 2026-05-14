/**
 * /api/email/campaigns/[slug]/review
 *
 * GET  → CampaignReview (cache-only, 202 if not yet generated)
 * POST → body {action: "refresh"} → force regenerate (rate-limited + per-slug singleflight)
 */

import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import {
  assertSafeSlug,
  getCampaign,
  type BedrockInvoke,
} from "@/lib/email/campaigns";
import {
  loadCampaignReview,
  regenerateReview,
  type CampaignReview,
} from "@/lib/email/campaign-review";
import { rateLimitTake, rateLimitResponse } from "@/lib/rate-limit";
import { respondError } from "@/lib/route-helpers";

const cacheOnlyInvoke: BedrockInvoke = async () => {
  throw new Error("ai-summary regeneration disabled on GET (cache-only)");
};

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Ctx {
  params: Promise<{ slug: string }> | { slug: string };
}

async function readSlug(ctx: Ctx): Promise<string> {
  const params = await ctx.params;
  return params.slug;
}

function validateSlug(slug: string): NextResponse | null {
  if (!slug) return NextResponse.json({ error: "slug required" }, { status: 400 });
  try {
    assertSafeSlug(slug);
  } catch (err) {
    return NextResponse.json(
      { error: `invalid slug: ${(err as Error).message}` },
      { status: 400 },
    );
  }
  return null;
}

/**
 * A#4: GET must be cache-only — no Lambda/Qwen spend, no `.ai-review.json`
 * write side-effect. Read the cache file directly via `loadCampaignReview`
 * and degrade to 202 (with a payload-shaped placeholder) when no cache
 * exists yet, so the client knows to POST refresh to generate.
 */
export const GET = withRouteAuth<Ctx>(async (_req, ctx) => {
  const slug = await readSlug(ctx);
  const bad = validateSlug(slug);
  if (bad) return bad;
  try {
    // Confirm campaign exists so a stale GET surfaces 404 cleanly.
    const detail = await getCampaign(slug, { invoke: cacheOnlyInvoke });
    if (!detail) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    const cached = await loadCampaignReview(slug);
    if (cached) return NextResponse.json(cached);
    // No cache yet — return a degraded payload + 202 so the UI can render
    // a "review not yet generated" state and offer a refresh button.
    const placeholder: CampaignReview = {
      schemaVersion: 0,
      generatedAt: new Date(0).toISOString(),
      modelId: "",
      replyCountAtGeneration: 0,
      rosterCountAtGeneration: detail.roster.length,
      executiveSummary: null,
      themes: [],
      rankedResponders: [],
      spotlightNonResponders: [],
    };
    return NextResponse.json(
      {
        ...placeholder,
        notReady: true,
        message:
          "review has not been generated yet — POST {action:'refresh'} to generate",
      },
      { status: 202 },
    );
  } catch (err) {
    // BUG_AUDIT #048: stop returning the raw exception message to the
    // wire. respondError logs the detail server-side.
    return respondError(500, "campaign review failed", err);
  }
});

interface ActionBody {
  action?: unknown;
}

/**
 * A#6: per-slug singleflight + per-slug rate limiting around POST refresh.
 * - Singleflight: collapses concurrent identical refreshes onto one in-flight
 *   regeneration so a double-click never spawns a second Lambda call.
 * - Rate limit: 3 refreshes / 5 min per slug — generous enough for human use,
 *   blocks runaway clients.
 */
const REFRESH_INFLIGHT = new Map<string, Promise<CampaignReview>>();

export const POST = withRouteAuth<Ctx>(async (req, ctx) => {
  const slug = await readSlug(ctx);
  const bad = validateSlug(slug);
  if (bad) return bad;

  let raw: ActionBody;
  try {
    raw = (await req.json()) as ActionBody;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const action = typeof raw.action === "string" ? raw.action : "";

  if (action !== "refresh") {
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  }

  const rl = rateLimitTake(`campaign-review-refresh:${slug}`, {
    limit: 3,
    windowMs: 5 * 60_000,
  });
  if (!rl.ok) return rateLimitResponse(rl.retryAfterSec);

  try {
    let inflight = REFRESH_INFLIGHT.get(slug);
    if (!inflight) {
      inflight = regenerateReview(slug).finally(() => {
        // Only clear the singleflight entry if it's still ours; otherwise
        // a fresh request that arrived during ours has taken over.
        if (REFRESH_INFLIGHT.get(slug) === inflight) {
          REFRESH_INFLIGHT.delete(slug);
        }
      });
      REFRESH_INFLIGHT.set(slug, inflight);
    }
    const review = await inflight;
    return NextResponse.json(review);
  } catch (err) {
    // BUG_AUDIT #048: redact internal error detail. The "campaign
    // not found" sentinel is preserved as a 404 with a stable public
    // message; everything else collapses to a generic 500.
    const msg = (err as Error)?.message ?? "";
    if (msg.startsWith("campaign not found")) {
      return respondError(404, "not found", err);
    }
    return respondError(500, "campaign review failed", err);
  }
});
