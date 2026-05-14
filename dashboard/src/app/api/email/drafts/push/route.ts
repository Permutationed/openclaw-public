/**
 * POST /api/email/drafts/push
 *
 * Creates Outlook Drafts from generated lead replies without sending them.
 * The request can optionally target one Outlook account, which lets the
 * dashboard push the operator's and the co-founder's queues independently.
 */

import { NextResponse } from "next/server";
import { openLeadsDb } from "@/lib/leads/db";
import { resolveLeadsDbPath } from "@/lib/leads/db-path";
import { pushPendingDraftsToOutlook } from "@/lib/leads/draft-pusher";
import { withRouteAuth } from "@/lib/route-auth";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// BUG_AUDIT #008: 16KB cap. Body carries `targetInbox` and `limit`
// only — both tiny scalars. Larger bodies are abuse.
const MAX_DRAFTS_PUSH_BODY = 16 * 1024;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeLimit(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 100;
  return Math.max(1, Math.min(Math.trunc(n), 200));
}

function normalizeTargetInbox(value: unknown): {
  ok: boolean;
  targetInbox?: string;
  error?: string;
} {
  if (value === undefined || value === null || value === "") {
    return { ok: true };
  }
  if (typeof value !== "string") {
    return { ok: false, error: "targetInbox must be an email string" };
  }
  const targetInbox = value.trim().toLowerCase();
  if (!targetInbox) return { ok: true };
  if (!EMAIL_RE.test(targetInbox)) {
    return { ok: false, error: "targetInbox must be a valid email" };
  }
  return { ok: true, targetInbox };
}

export const POST = withRouteAuth(async (req: Request) => {
  // Preserve the prior "empty body is OK → defaults to {}" semantics.
  // Use boundedJsonBody only when there is actually a body to read so
  // we don't fail an empty-body POST on JSON.parse(""). Oversize
  // bodies still reject with 413 from the helper's CL preflight +
  // stream guard.
  let body: Record<string, unknown> = {};
  const contentLength = req.headers.get("content-length");
  const hasBody =
    contentLength === null
      ? req.body !== null
      : Number(contentLength) > 0;
  if (hasBody) {
    const parsed = await boundedJsonBody<Record<string, unknown>>(
      req,
      MAX_DRAFTS_PUSH_BODY,
    );
    if (!parsed.ok) {
      if (parsed.status === 413) {
        return NextResponse.json({ error: parsed.error }, { status: 413 });
      }
      // The legacy code only 400d on a body that contained text but
      // failed JSON.parse. If the stream turned out to be empty (no
      // content-length set and an empty body), treat as the legacy
      // empty-body path: fall through with default {}. We detect this
      // by re-checking that the helper's "invalid JSON" was on a
      // truly empty payload.
      if (
        parsed.status === 400 &&
        parsed.error === "invalid JSON" &&
        contentLength === null
      ) {
        // empty body — preserve legacy default-to-{}.
      } else {
        return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
      }
    } else {
      body = parsed.body ?? {};
    }
  }

  const target = normalizeTargetInbox(body.targetInbox);
  if (!target.ok) {
    return NextResponse.json({ error: target.error }, { status: 400 });
  }
  const limit = normalizeLimit(body.limit);

  const db = openLeadsDb(resolveLeadsDbPath());
  try {
    const result = await pushPendingDraftsToOutlook(db, {
      limit,
      targetInbox: target.targetInbox,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return NextResponse.json(
      { error: (err as Error).message },
      { status: 500 },
    );
  } finally {
    db.close();
  }
});
