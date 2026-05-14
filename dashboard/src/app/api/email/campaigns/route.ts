/**
 * /api/email/campaigns
 *
 * GET  → { campaigns: CampaignSummary[] }
 * POST → body = NewCampaignInput → { slug }
 *
 * Wrapped with `withRouteAuth`. Run on the Node.js runtime so the underlying
 * file-store + AppleScript paths work; force-dynamic so Next doesn't try
 * to cache list results.
 */

import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import {
  createCampaign,
  listCampaigns,
  type BedrockInvoke,
  type NewCampaignInput,
  type SendMode,
} from "@/lib/email/campaigns";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * A#1: GET listing must be cache-only — no Bedrock spend, no model calls.
 * Stream 1 cannot edit `lib/email/campaigns.ts` (Stream 3 owns it), so we
 * inject a Bedrock `invoke` deps that throws synthesizing the LLM call to
 * a hard failure. The lib's `generateAiSummary` catches throws and returns
 * a deterministic degraded summary, so GET still succeeds without spending
 * model budget. POST refresh paths (e.g. createCampaign) continue to use
 * the real default invoke since they don't pass deps.invoke.
 */
const cacheOnlyInvoke: BedrockInvoke = async () => {
  throw new Error("ai-summary regeneration disabled on GET (cache-only)");
};

export const GET = withRouteAuth(async () => {
  try {
    const campaigns = await listCampaigns({ invoke: cacheOnlyInvoke });
    return NextResponse.json({ campaigns });
  } catch (err) {
    console.warn("[email/campaigns] list failed:", (err as Error).message);
    return NextResponse.json({ error: "list failed" }, { status: 500 });
  }
});

interface RawBody {
  name?: unknown;
  fromAccount?: unknown;
  template?: unknown;
  audience?: unknown;
  sendMode?: unknown;
}

function badRequest(error: string): Response {
  return NextResponse.json({ error }, { status: 400 });
}

function asTrimmedString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function parseTemplate(v: unknown): { subject: string; body: string } | null {
  if (!v || typeof v !== "object") return null;
  const obj = v as { subject?: unknown; body?: unknown };
  if (typeof obj.subject !== "string" || !obj.subject.trim()) return null;
  if (typeof obj.body !== "string") return null;
  return { subject: obj.subject.trim(), body: obj.body };
}

// BUG_AUDIT #074: validate scheduled timestamps (must be ISO-parseable
// AND in the future) and cap audience sizes / CSV bytes so a single
// POST cannot create a multi-MB campaign.
const MAX_CSV_BYTES = 5 * 1024 * 1024; // 5 MiB
const MAX_ROSTER_ROWS = 10_000;
const MAX_REQ_BODY_BYTES = 8 * 1024 * 1024; // 8 MiB

function parseSendMode(v: unknown): SendMode | null {
  if (!v || typeof v !== "object") return null;
  const obj = v as { kind?: unknown; at?: unknown };
  if (obj.kind === "now") return { kind: "now" };
  if (obj.kind === "scheduled" && typeof obj.at === "string" && obj.at.trim()) {
    // BUG_AUDIT #074: reject malformed/past scheduled timestamps so the
    // scheduler doesn't pick up a stale at-time and immediately fire.
    const ts = Date.parse(obj.at);
    if (!Number.isFinite(ts)) return null;
    if (ts <= Date.now()) return null;
    return { kind: "scheduled", at: obj.at };
  }
  return null;
}

function parseAudience(v: unknown): NewCampaignInput["audience"] | null {
  if (!v || typeof v !== "object") return null;
  const obj = v as { kind?: unknown; csvText?: unknown; rows?: unknown };
  if (obj.kind === "csv") {
    if (typeof obj.csvText !== "string") return null;
    // BUG_AUDIT #074: cap CSV byte size at the boundary.
    if (Buffer.byteLength(obj.csvText, "utf8") > MAX_CSV_BYTES) return null;
    return { kind: "csv", csvText: obj.csvText };
  }
  if (obj.kind === "rosterRows" && Array.isArray(obj.rows)) {
    // BUG_AUDIT #074: cap roster row count.
    if (obj.rows.length > MAX_ROSTER_ROWS) return null;
    const out: Array<{ name: string; email: string; company?: string } & Record<string, string>> = [];
    for (const r of obj.rows) {
      if (!r || typeof r !== "object") return null;
      const rr = r as Record<string, unknown>;
      if (typeof rr.name !== "string" || typeof rr.email !== "string") return null;
      const row: { name: string; email: string; company?: string } & Record<string, string> = {
        name: rr.name,
        email: rr.email,
      };
      if (typeof rr.company === "string") row.company = rr.company;
      for (const [k, vv] of Object.entries(rr)) {
        if (k === "name" || k === "email" || k === "company") continue;
        if (typeof vv === "string") row[k] = vv;
      }
      out.push(row);
    }
    return { kind: "rosterRows", rows: out };
  }
  return null;
}

export const POST = withRouteAuth(async (req) => {
  // BUG_AUDIT #074: bound the inbound body BEFORE parsing.
  const { boundedJsonBody } = await import("@/lib/route-helpers");
  const parsed = await boundedJsonBody<RawBody>(
    req,
    MAX_REQ_BODY_BYTES,
    (x): x is RawBody => !!x && typeof x === "object" && !Array.isArray(x),
  );
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  const raw = parsed.body;

  const name = asTrimmedString(raw.name);
  if (!name) return badRequest("name is required");
  const fromAccount = asTrimmedString(raw.fromAccount);
  if (!fromAccount) return badRequest("fromAccount is required");
  const template = parseTemplate(raw.template);
  if (!template) return badRequest("template.subject and template.body are required");
  const audience = parseAudience(raw.audience);
  if (!audience) return badRequest("audience is required (csv or rosterRows)");
  const sendMode = parseSendMode(raw.sendMode);
  if (!sendMode) return badRequest("sendMode is required");

  try {
    const result = await createCampaign({
      name,
      fromAccount,
      template,
      audience,
      sendMode,
    });
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    console.warn("[email/campaigns] create failed:", (err as Error).message);
    return NextResponse.json(
      { error: (err as Error).message ?? "create failed" },
      { status: 500 },
    );
  }
});
