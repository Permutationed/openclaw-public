import { NextResponse } from "next/server";
import { join } from "node:path";
import { env } from "@/lib/env";
import { openLeadsDb } from "@/lib/leads/db";
import { withRouteAuth } from "@/lib/route-auth";
import { sendViaOutlook } from "@/lib/channels/email";
import { appendEvent } from "@/server/audit";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// BUG_AUDIT #008: 16KB cap. Body carries leadId + action + optional
// draftOverride. 16KB leaves room for an edited reply body but stops
// arbitrary memory growth ahead of sqlite + Outlook side effects.
const MAX_LEADS_ACT_BODY = 16 * 1024;

interface ActBody {
  leadId?: string;
  action?: string;
  draftOverride?: string;
}

const ALLOWED_ACTIONS = ["send", "discard", "edit"] as const;
type LeadActAction = (typeof ALLOWED_ACTIONS)[number];

function isAllowedAction(value: unknown): value is LeadActAction {
  return typeof value === "string" && (ALLOWED_ACTIONS as readonly string[]).includes(value);
}

/** Strip stacked `Re:` / `RE:` prefixes so we don't end up with `Re: Re: Re: subject`. */
function buildReplySubject(subject: string): string {
  let s = subject.trim();
  while (/^re\s*:\s*/i.test(s)) {
    s = s.replace(/^re\s*:\s*/i, "").trim();
  }
  return `Re: ${s}`;
}

export const POST = withRouteAuth(async (req) => {
  const parsed = await boundedJsonBody<ActBody>(req, MAX_LEADS_ACT_BODY);
  if (!parsed.ok) {
    // Preserve the prior "tolerate parse errors" shape (the legacy
    // catch returned `{}`, which then 400d on missing leadId). 413
    // oversize must surface so callers see the cap.
    if (parsed.status === 413) {
      return NextResponse.json(
        { ok: false, error: parsed.error },
        { status: parsed.status },
      );
    }
  }
  const body: ActBody = parsed.ok ? parsed.body : ({} as ActBody);

  if (!body.leadId || typeof body.leadId !== "string") {
    return NextResponse.json({ ok: false, error: "leadId (string) required" }, { status: 400 });
  }
  if (!isAllowedAction(body.action)) {
    // Validate action against the exact allowed set BEFORE any I/O.
    // Previously any truthy `action` other than "discard"/"edit" fell
    // through to the send path, so a typo or attacker-supplied
    // value like "archive" triggered an Outlook send.
    return NextResponse.json(
      { ok: false, error: `action must be one of: ${ALLOWED_ACTIONS.join(", ")}` },
      { status: 400 },
    );
  }
  const action: LeadActAction = body.action;

  const dbPath = join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
  const db = openLeadsDb(dbPath);
  try {
    const lead = db.getLeadById(body.leadId);
    if (!lead) return NextResponse.json({ ok: false, error: "lead not found" }, { status: 404 });

    if (action === "discard") {
      // Discard from any state — but report the prior state so callers
      // can see if they discarded something already sent.
      db.updateLeadAction(lead.id, "discarded");
      safeAppendEvent({
        ts: Date.now(),
        kind: "lead.discard",
        what: `discarded lead from ${lead.fromEmail}`,
        actor: "user",
        meta: { leadId: lead.id, fromEmail: lead.fromEmail, category: lead.category },
      });
      return NextResponse.json({ ok: true, lead: db.getLeadById(lead.id) });
    }

    if (action === "edit") {
      if (typeof body.draftOverride !== "string") {
        return NextResponse.json({ ok: false, error: "draftOverride required for edit" }, { status: 400 });
      }
      // Edit only meaningful while pending. Don't overwrite a sent draft.
      if (lead.action !== "pending") {
        return NextResponse.json(
          { ok: false, error: `cannot edit a ${lead.action} lead` },
          { status: 409 },
        );
      }
      db.updateLeadAction(lead.id, "pending", { draftReply: body.draftOverride });
      return NextResponse.json({ ok: true, lead: db.getLeadById(lead.id) });
    }

    // ---- send ----
    // B-7: validate draftOverride type the same way edit does. JSON
    // input can legally provide an object/number/array here; without
    // the runtime check, calling .trim() on a non-string crashed with
    // a 500 instead of a clean 400.
    if (
      body.draftOverride !== undefined &&
      typeof body.draftOverride !== "string"
    ) {
      return NextResponse.json(
        { ok: false, error: "draftOverride must be a string when provided" },
        { status: 400 },
      );
    }
    const draft = body.draftOverride ?? lead.draftReply ?? "";
    if (!draft.trim()) {
      return NextResponse.json({ ok: false, error: "no draft to send" }, { status: 400 });
    }

    // Atomic claim: only one caller can transition pending → sending.
    // Concurrent / double-clicked / replayed sends will see 0 changes
    // and bail before calling Outlook.
    const claimed = db.transitionLeadAction(lead.id, "pending", "sending", {
      draftReply: draft,
    });
    if (claimed === 0) {
      const current = db.getLeadById(lead.id);
      if (current?.action === "sent") {
        return NextResponse.json(
          {
            ok: false,
            error: "lead already sent",
            lead: current,
          },
          { status: 409 },
        );
      }
      return NextResponse.json(
        {
          ok: false,
          error: `lead is ${current?.action ?? "unknown"}, not pending — refusing to send`,
          lead: current,
        },
        { status: 409 },
      );
    }

    let result;
    try {
      result = await sendViaOutlook({
        to: [lead.fromEmail],
        subject: buildReplySubject(lead.subject),
        body: draft,
        // Reply from the same Outlook account that received the lead. Empty
        // string (legacy rows) falls back to the default account.
        fromAccount: lead.targetInbox || undefined,
      });
    } catch (err) {
      // B-21: Outlook helper threw — revert the claim only if the row
      // is still in "sending". Without the CAS, a concurrent request
      // that already transitioned the row to "sent" could be clobbered
      // back to "pending" by this error path, hiding a real send.
      db.transitionLeadAction(lead.id, "sending", "pending", { draftReply: draft });
      return NextResponse.json(
        { ok: false, error: `outlook helper threw: ${(err as Error).message}` },
        { status: 502 },
      );
    }

    if (!result.ok) {
      // B-21: vendor returned a failure — same conditional revert.
      db.transitionLeadAction(lead.id, "sending", "pending", { draftReply: draft });
      return NextResponse.json(
        { ok: false, error: result.error ?? "send failed" },
        { status: 502 },
      );
    }

    db.updateLeadAction(lead.id, "sent", {
      sentMessageId: result.messageId,
      draftReply: draft,
    });

    // All audit operations are now best-effort — they no longer turn a
    // confirmed Outlook send into a 500 response. Audit failures
    // are reported alongside the success outcome rather than masking it.
    const auditWarnings: string[] = [];
    safeAppendEvent({
      ts: Date.now(),
      kind: "lead.send",
      what: `sent lead reply → ${lead.fromEmail}`,
      actor: "user",
      meta: {
        leadId: lead.id,
        fromEmail: lead.fromEmail,
        category: lead.category,
        messageId: result.messageId,
      },
    }, auditWarnings);

    try {
      const { mkdirSync, writeFileSync, renameSync } = await import("node:fs");
      const auditDir = join(env.HOME, "Documents", "openclaw-runs", "leads");
      mkdirSync(auditDir, { recursive: true });
      // Sanitize the timestamp + include messageId in the filename so
      // re-sends or rapid actions on the same lead can't collide.
      const safeTs = new Date().toISOString().replace(/[^0-9TZ.-]/g, "_");
      const safeMsg = String(result.messageId ?? "no-id").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60);
      const auditPath = join(auditDir, `${safeTs}-${lead.id}-${safeMsg}.json`);
      const tmp = `${auditPath}.tmp`;
      writeFileSync(tmp, JSON.stringify({
        leadId: lead.id, sentMessageId: result.messageId,
        to: [lead.fromEmail], subject: buildReplySubject(lead.subject), draft,
        sentAt: new Date().toISOString(),
      }, null, 2));
      renameSync(tmp, auditPath);
    } catch (err) {
      auditWarnings.push(`json audit write failed: ${(err as Error).message}`);
    }

    return NextResponse.json({
      ok: true,
      lead: db.getLeadById(lead.id),
      messageId: result.messageId,
      auditWarnings: auditWarnings.length ? auditWarnings : undefined,
    });
  } finally {
    db.close();
  }
});

function safeAppendEvent(
  ev: Parameters<typeof appendEvent>[0],
  warnings?: string[],
): void {
  try {
    appendEvent(ev);
  } catch (err) {
    warnings?.push(`audit event append failed: ${(err as Error).message}`);
  }
}
