/**
 * /api/email/campaigns/[slug]
 *
 * GET  → CampaignDetail | 404
 * POST → body = { action: "start" | "pause" | "resume" | "delete", sendMode? }
 */

import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import {
  assertSafeSlug,
  getCampaign,
  runCampaign,
  pauseCampaign,
  resumeCampaign,
  deleteCampaign,
  type BedrockInvoke,
  type SendMode,
} from "@/lib/email/campaigns";

/**
 * A#2: GET detail must be cache-only — no Bedrock spend, no model calls.
 * Same approach as the list route: inject an `invoke` that throws so the
 * underlying `generateAiSummary` falls back to a deterministic degraded
 * summary. POST actions (start/pause/resume/delete) do not pass deps so
 * they continue to use the default invoke when needed.
 */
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

/**
 * B-3: reject slugs that would let an attacker traverse out of the
 * campaigns root. `assertSafeSlug` throws on `..`/`/`/`\` and any
 * non-alphanumeric/-hyphen character; we surface that as 400.
 */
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

export const GET = withRouteAuth<Ctx>(async (_req, ctx) => {
  const slug = await readSlug(ctx);
  const bad = validateSlug(slug);
  if (bad) return bad;
  const detail = await getCampaign(slug, { invoke: cacheOnlyInvoke });
  if (!detail) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(detail);
});

interface ActionBody {
  action?: unknown;
  sendMode?: unknown;
}

/**
 * BUG_AUDIT #011: validate `sendMode.at` strictly. Previously any
 * non-empty string was accepted and forwarded to `runCampaign`, which
 * meant a past date or gibberish like "tomorrow" passed straight through
 * — past dates triggered immediate sends, and unparseable strings
 * confused the scheduler downstream. Require ISO-parseable, in the
 * future, and within 90 days from now.
 */
const SCHEDULED_MAX_HORIZON_MS = 90 * 24 * 3600 * 1000;

function validateScheduledSendAt(
  raw: unknown,
):
  | { ok: true; iso: string }
  | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "scheduledSendAt required" };
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    return { ok: false, error: "scheduledSendAt is not a valid ISO date" };
  }
  const now = Date.now();
  if (ms < now) {
    return { ok: false, error: "scheduledSendAt is in the past" };
  }
  if (ms > now + SCHEDULED_MAX_HORIZON_MS) {
    return {
      ok: false,
      error: "scheduledSendAt is more than 90 days in the future",
    };
  }
  return { ok: true, iso: new Date(ms).toISOString() };
}

type SendModeParseResult =
  | { ok: true; mode: SendMode | undefined }
  | { ok: false; error: string };

function parseSendMode(v: unknown): SendModeParseResult {
  if (v === undefined || v === null) return { ok: true, mode: undefined };
  if (typeof v !== "object") return { ok: true, mode: undefined };
  const obj = v as { kind?: unknown; at?: unknown };
  if (obj.kind === "now") return { ok: true, mode: { kind: "now" } };
  if (obj.kind === "scheduled") {
    const validated = validateScheduledSendAt(obj.at);
    if (!validated.ok) return { ok: false, error: validated.error };
    return { ok: true, mode: { kind: "scheduled", at: validated.iso } };
  }
  return { ok: true, mode: undefined };
}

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

  // Confirm the campaign exists for any action; lets us return 404 cleanly.
  // BUG_AUDIT #075: previously delete short-circuited the existence check
  // and always returned 200 ok — callers couldn't tell whether they'd
  // really removed a campaign or hit a typo'd slug. Treat delete the same.
  const exists = await getCampaign(slug);
  if (!exists) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  try {
    switch (action) {
      case "start": {
        const parsed = parseSendMode(raw.sendMode);
        if (!parsed.ok) {
          return NextResponse.json({ error: parsed.error }, { status: 400 });
        }
        const result = await runCampaign(slug, parsed.mode);
        return NextResponse.json(result);
      }
      case "pause":
        await pauseCampaign(slug);
        return NextResponse.json({ ok: true });
      case "resume":
        await resumeCampaign(slug);
        return NextResponse.json({ ok: true });
      case "delete":
        await deleteCampaign(slug);
        return NextResponse.json({ ok: true });
      default:
        return NextResponse.json({ error: "unknown action" }, { status: 400 });
    }
  } catch (err) {
    console.warn(
      `[email/campaigns/${slug}] ${action} failed:`,
      (err as Error).message,
    );
    return NextResponse.json(
      { error: (err as Error).message ?? "action failed" },
      { status: 500 },
    );
  }
});
