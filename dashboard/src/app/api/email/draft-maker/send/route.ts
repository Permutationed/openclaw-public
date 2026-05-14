/**
 * POST /api/email/draft-maker/send
 *
 * Fires a draft from the new Important Inbox surface. For send-now mode it
 * invokes the existing Outlook AppleScript sender. For scheduled mode it
 * persists the request to draft-maker-scheduled.jsonl for a future scheduler
 * tick to pick up — the actual scheduled-send execution lives outside this
 * route.
 */

import { NextResponse } from "next/server";
import { join } from "node:path";
import { mkdir, appendFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { env } from "@/lib/env";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { sendViaOutlook, saveDraftViaOutlook } from "@/lib/channels/email";
import { appendEvent } from "@/server/audit";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// BUG_AUDIT #008: 64KB cap. Carries to/subject/body/fromAccount +
// sendMode — `body` is the largest field (the email content) and
// MAX_BODY_CHARS below caps it at 256K chars; this 64KB envelope
// covers the realistic mail bodies even though the per-field cap
// is char-count based. (256KB chars rarely encode to >64KB UTF-8
// for typical mail; oversize bodies are abuse.)
const MAX_DRAFT_MAKER_SEND_BODY = 64 * 1024;

interface RawBody {
  to?: unknown;
  subject?: unknown;
  body?: unknown;
  fromAccount?: unknown;
  sendMode?: unknown;
}

function badRequest(error: string): Response {
  return NextResponse.json({ ok: false, error }, { status: 400 });
}

function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

// BUG_AUDIT #079: reject obvious bad email addresses before invoking the
// AppleScript Outlook send (it has no input validation of its own; an
// invalid recipient surfaces as an opaque "send failed" 500). Cap text
// fields too so a single POST cannot hand the AppleScript runner a
// many-MB body.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_TO_CHARS = 320;        // RFC 5321 line limit
const MAX_SUBJECT_CHARS = 1024;
const MAX_BODY_CHARS = 256 * 1024;
const MAX_FROM_CHARS = 320;

interface SendModeNow {
  kind: "now";
}
interface SendModeScheduled {
  kind: "scheduled";
  at: string;
}
interface SendModeDraft {
  kind: "draft";
}
type SendMode = SendModeNow | SendModeScheduled | SendModeDraft;

function parseSendMode(v: unknown): SendMode | { error: string } {
  if (!v || typeof v !== "object") return { error: "sendMode is required" };
  const m = v as { kind?: unknown; at?: unknown };
  if (m.kind === "now") return { kind: "now" };
  if (m.kind === "draft") return { kind: "draft" };
  if (m.kind === "scheduled") {
    const at = asNonEmptyString(m.at);
    if (!at) return { error: "scheduled sendMode requires 'at'" };
    const ts = Date.parse(at);
    if (!Number.isFinite(ts)) return { error: "scheduled 'at' must be ISO 8601" };
    if (ts <= Date.now()) return { error: "scheduled 'at' must be in the future" };
    return { kind: "scheduled", at };
  }
  return { error: "sendMode.kind must be 'now', 'scheduled', or 'draft'" };
}

const SCHEDULED_PATH_SEGMENTS = [
  ".openclaw",
  "dashboard",
  "email",
  "draft-maker-scheduled.jsonl",
] as const;

async function persistScheduled(entry: {
  id: string;
  to: string;
  subject: string;
  body: string;
  fromAccount: string;
  fireAt: string;
  createdAt: string;
}): Promise<void> {
  const filePath = join(env.HOME, ...SCHEDULED_PATH_SEGMENTS);
  await mkdir(join(env.HOME, ".openclaw", "dashboard", "email"), {
    recursive: true,
  });
  await appendFile(filePath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();

  const parsed = await boundedJsonBody<RawBody>(req, MAX_DRAFT_MAKER_SEND_BODY);
  if (!parsed.ok) {
    return NextResponse.json(
      { ok: false, error: parsed.error },
      { status: parsed.status },
    );
  }
  const raw = parsed.body;

  const to = asNonEmptyString(raw.to);
  if (!to) return badRequest("to is required");
  // BUG_AUDIT #079: validate email + cap field sizes.
  if (to.length > MAX_TO_CHARS) return badRequest(`to too long (max ${MAX_TO_CHARS})`);
  if (!EMAIL_RE.test(to)) return badRequest("to is not a valid email address");
  const subject = asNonEmptyString(raw.subject);
  if (!subject) return badRequest("subject is required");
  if (subject.length > MAX_SUBJECT_CHARS) return badRequest(`subject too long (max ${MAX_SUBJECT_CHARS})`);
  const body = asNonEmptyString(raw.body);
  if (!body) return badRequest("body is required");
  if (body.length > MAX_BODY_CHARS) return badRequest(`body too long (max ${MAX_BODY_CHARS})`);
  const fromAccount = asNonEmptyString(raw.fromAccount);
  if (!fromAccount) return badRequest("fromAccount is required");
  if (fromAccount.length > MAX_FROM_CHARS) return badRequest(`fromAccount too long`);
  if (!EMAIL_RE.test(fromAccount)) return badRequest("fromAccount is not a valid email address");

  const sendMode = parseSendMode(raw.sendMode);
  if ("error" in sendMode) return badRequest(sendMode.error);

  if (sendMode.kind === "scheduled") {
    const id = randomUUID();
    try {
      await persistScheduled({
        id,
        to,
        subject,
        body,
        fromAccount,
        fireAt: sendMode.at,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      console.warn(
        "[email/draft-maker/send] failed to persist scheduled entry:",
        (err as Error).message,
      );
      return NextResponse.json(
        { ok: false, error: "failed to schedule send" },
        { status: 500 },
      );
    }
    appendEvent({
      ts: Date.now(),
      kind: "email.draft_maker.scheduled",
      what: `scheduled email to ${to} at ${sendMode.at}`,
      actor: "user",
      meta: { id, fromAccount, fireAt: sendMode.at },
    });
    return NextResponse.json({ ok: true, messageId: id });
  }

  if (sendMode.kind === "draft") {
    // Persist to Outlook's Drafts folder without sending.
    try {
      const result = await saveDraftViaOutlook({
        to: [to],
        subject,
        body,
        fromAccount,
      });
      if (!result.ok) {
        return NextResponse.json(
          { ok: false, error: result.error ?? "save draft failed" },
          { status: 500 },
        );
      }
      appendEvent({
        ts: Date.now(),
        kind: "email.draft_maker.draft_saved",
        what: `saved Outlook draft for ${to}`,
        actor: "user",
        meta: { messageId: result.messageId, fromAccount },
      });
      return NextResponse.json({ ok: true, messageId: result.messageId });
    } catch (err) {
      console.warn(
        "[email/draft-maker/send] saveDraftViaOutlook threw:",
        (err as Error).message,
      );
      return NextResponse.json(
        { ok: false, error: (err as Error).message || "save draft failed" },
        { status: 500 },
      );
    }
  }

  // sendMode.kind === "now"
  try {
    const result = await sendViaOutlook({
      to: [to],
      subject,
      body,
      fromAccount,
    });
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error ?? "send failed" },
        { status: 500 },
      );
    }
    appendEvent({
      ts: Date.now(),
      kind: "email.draft_maker.sent",
      what: `sent email to ${to}`,
      actor: "user",
      meta: { messageId: result.messageId, fromAccount },
    });
    return NextResponse.json({ ok: true, messageId: result.messageId });
  } catch (err) {
    console.warn(
      "[email/draft-maker/send] sendViaOutlook threw:",
      (err as Error).message,
    );
    return NextResponse.json(
      { ok: false, error: (err as Error).message || "send failed" },
      { status: 500 },
    );
  }
});
