/**
 * /api/email/campaigns/[slug]/review/export.csv
 *
 * GET → text/csv — ranked responders with rationale.
 * Columns: rank, name, email, company, role, score, intent_tags, theme, rationale, reply_excerpt, received_at
 */

import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import { assertSafeSlug } from "@/lib/email/campaigns";
import {
  loadCampaignReview,
  type CampaignReviewResponder,
} from "@/lib/email/campaign-review";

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
 * A#7: defeat spreadsheet formula injection. Excel/Sheets/Numbers treat
 * cells starting with `=`, `+`, `-`, `@`, TAB, or CR as formulas. Prefix a
 * single quote so the cell renders as plain text. We do this BEFORE the
 * comma/quote/newline test so the prefix is always retained even when no
 * extra quoting is needed (and gets quoted itself when other special
 * chars are present).
 */
function neutralizeFormula(s: string): string {
  if (s.length === 0) return s;
  const first = s.charCodeAt(0);
  // = + - @ TAB CR
  if (
    first === 0x3d ||
    first === 0x2b ||
    first === 0x2d ||
    first === 0x40 ||
    first === 0x09 ||
    first === 0x0d
  ) {
    return `'${s}`;
  }
  return s;
}

function csvEscape(v: string | null | undefined): string {
  if (v == null) return "";
  const s = neutralizeFormula(String(v));
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function row(r: CampaignReviewResponder, rank: number): string {
  return [
    csvEscape(String(rank)),
    csvEscape(r.name),
    csvEscape(r.email),
    csvEscape(r.company),
    csvEscape(r.role),
    csvEscape(r.score),
    csvEscape(r.intentTags.join("; ")),
    csvEscape(r.themeLabel),
    csvEscape(r.rationale),
    csvEscape(r.replyExcerpt),
    csvEscape(r.receivedAt),
  ].join(",");
}

const HEADERS = [
  "rank",
  "name",
  "email",
  "company",
  "role",
  "score",
  "intent_tags",
  "theme",
  "rationale",
  "reply_excerpt",
  "received_at",
].join(",");

/**
 * A#5: export must NOT regenerate the review. Read only the cached file.
 * If no cache exists yet, return 409 so the operator gets a clear error
 * (rather than spending model budget on a download click).
 */
export const GET = withRouteAuth<Ctx>(async (_req, ctx) => {
  const slug = await readSlug(ctx);
  const bad = validateSlug(slug);
  if (bad) return bad;
  try {
    const review = await loadCampaignReview(slug);
    if (!review) {
      return NextResponse.json(
        {
          error:
            "review has not been generated yet — POST /review {action:'refresh'} first",
        },
        { status: 409 },
      );
    }
    const lines: string[] = [HEADERS];
    for (const [idx, r] of review.rankedResponders.entries()) {
      lines.push(row(r, idx + 1));
    }
    const body = lines.join("\n") + "\n";
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${slug}-review.csv"`,
      },
    });
  } catch (err) {
    const msg = (err as Error).message ?? "failed";
    console.warn(`[email/campaigns/${slug}/review/export.csv] failed:`, msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});
