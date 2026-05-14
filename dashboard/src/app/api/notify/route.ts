import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { mkdir, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { env } from "@/lib/env";
import { ensureBooted } from "@/server/boot";
import { sendTelegram } from "@/lib/channels/telegram";
import { sendViaOutlook } from "@/lib/channels/email";
import { writeEmailOutboxAudit } from "@/lib/channels/email-audit";
import { withRouteAuth } from "@/lib/route-auth";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// BUG_AUDIT #006: 64KB cap on the inbound body. Notify carries a
// channel + recipient + body/subject/link — all small fields. Per-
// channel char limits (TELEGRAM_MAX_CHARS, EMAIL_NOTIFY_MAX_CHARS)
// still apply BELOW this cap; this just stops a single caller from
// buffering arbitrary memory before any field validation runs.
const MAX_NOTIFY_BODY = 64 * 1024;

const execFileAsync = promisify(execFile);
// resolveEmailRecipients returns null when nothing is configured; the route 503s rather than substituting any default.

interface NotifyBody {
  channel?: string;
  recipient?: string;
  to?: string | string[];
  subject?: string;
  body?: string;
  text?: string;
  link?: string;
  dry?: boolean;
}

async function queueNotify(input: {
  channel: string;
  text: string;
  link?: string;
  reason: string;
}) {
  const item = {
    id: randomUUID(),
    channel: input.channel,
    text: input.text,
    link: input.link,
    reason: input.reason,
    createdAt: new Date().toISOString(),
  };
  const dir = join(env.OPENCLAW_DIR, "dashboard");
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, "notify-queue.jsonl"), JSON.stringify(item) + "\n", "utf8");
  return item;
}

async function readNotifyEmailFromKeychain(): Promise<string | null> {
  // macOS-only — skip off-darwin so the operator doesn't see noisy execFile errors.
  if (process.platform !== "darwin") return null;
  // D-111: Surface a clearer error when the USER value resolves empty so a
  // launchd-launched dashboard doesn't silently look up the keychain entry
  // under account "" (which always misses).
  const user = (process.env.USER ?? env.USER_ID ?? "").trim();
  if (!user) {
    console.warn(
      "[notify] readNotifyEmailFromKeychain: no USER env or env.USER_ID resolved; cannot look up keychain entry",
    );
    return null;
  }
  try {
    const { stdout } = await execFileAsync("/usr/bin/security", [
      "find-generic-password",
      "-a",
      user,
      "-s",
      "OPENCLAW_NOTIFY_EMAIL",
      "-w",
    ]);
    const value = stdout.trim();
    return value || null;
  } catch {
    return null;
  }
}

function coerceNotifyRecipients(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === "string") {
    return value.split(",").map((v) => v.trim()).filter(Boolean);
  }
  return [];
}

/** Null when nothing is configured; caller must surface a clear "unconfigured" error rather than substituting a default. */
async function resolveEmailRecipients(body: NotifyBody): Promise<string[] | null> {
  const explicit = coerceNotifyRecipients(body.to ?? body.recipient);
  if (explicit.length > 0) return explicit;
  const fromKeychain = await readNotifyEmailFromKeychain();
  if (fromKeychain) return [fromKeychain];
  const fromEnv = process.env.OPENCLAW_NOTIFY_EMAIL?.trim();
  if (fromEnv) return [fromEnv];
  return null;
}

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();
  const parsed = await boundedJsonBody<NotifyBody>(req, MAX_NOTIFY_BODY);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  }
  const body = parsed.body;
  // A#11: validate every untrusted field is a string (or absent) BEFORE
  // calling string methods on it. Previously `(body.channel ?? "").toLowerCase()`
  // threw a TypeError → opaque 500 when callers sent `{"channel":123}`.
  // Now we surface a structured 400 naming the offending field.
  const stringOrAbsent = (
    value: unknown,
    field: string,
  ): { ok: true; value: string } | { ok: false; res: Response } => {
    if (value === undefined || value === null) return { ok: true, value: "" };
    if (typeof value !== "string") {
      return {
        ok: false,
        res: NextResponse.json(
          { error: `field '${field}' must be a string` },
          { status: 400 },
        ),
      };
    }
    return { ok: true, value };
  };
  const channelCheck = stringOrAbsent(body.channel, "channel");
  if (!channelCheck.ok) return channelCheck.res;
  const recipientCheck = stringOrAbsent(body.recipient, "recipient");
  if (!recipientCheck.ok) return recipientCheck.res;
  const bodyCheck = stringOrAbsent(body.body, "body");
  if (!bodyCheck.ok) return bodyCheck.res;
  const textFieldCheck = stringOrAbsent(body.text, "text");
  if (!textFieldCheck.ok) return textFieldCheck.res;
  const linkCheck = stringOrAbsent(body.link, "link");
  if (!linkCheck.ok) return linkCheck.res;
  // `subject` is read later via String(...) so it tolerates non-strings,
  // but we still surface the same shape error for consistency.
  if (body.subject !== undefined && typeof body.subject !== "string") {
    return NextResponse.json(
      { error: "field 'subject' must be a string" },
      { status: 400 },
    );
  }
  // `to` may be string | string[] — already handled by coerceNotifyRecipients,
  // but reject other types up front to avoid surprising downstream behavior.
  if (
    body.to !== undefined &&
    typeof body.to !== "string" &&
    !Array.isArray(body.to)
  ) {
    return NextResponse.json(
      { error: "field 'to' must be a string or string[]" },
      { status: 400 },
    );
  }

  const channel = channelCheck.value.toLowerCase();
  const recipient = recipientCheck.value.trim();
  const text = (bodyCheck.value || textFieldCheck.value || "").trim();
  const link = linkCheck.value.trim() || undefined;

  if (!channel) return NextResponse.json({ error: "channel required" }, { status: 400 });
  if (!text) return NextResponse.json({ error: "body required" }, { status: 400 });
  if (body.dry === true) {
    return NextResponse.json({
      ok: true,
      delivered: false,
      dry: true,
      channel,
      recipient: recipient || null,
    });
  }

  // BUG_AUDIT #080: cap channel-specific message lengths so a single
  // notify request can't push multi-MB text into the queue or
  // downstream audit JSONL. Telegram's hard limit is 4096 chars; email
  // is generous (256KB) but bounded.
  const TELEGRAM_MAX_CHARS = 4_000;
  const EMAIL_NOTIFY_MAX_CHARS = 256 * 1024;
  const SUBJECT_MAX_CHARS = 1024;
  const LINK_MAX_CHARS = 2048;
  if (link && link.length > LINK_MAX_CHARS) {
    return NextResponse.json(
      { error: `link too long (max ${LINK_MAX_CHARS})` },
      { status: 413 },
    );
  }

  if (channel === "telegram") {
    if (text.length > TELEGRAM_MAX_CHARS) {
      return NextResponse.json(
        { error: `body too long for telegram (max ${TELEGRAM_MAX_CHARS} chars)` },
        { status: 413 },
      );
    }
    if (!recipient) {
      const queued = await queueNotify({
        channel,
        text,
        link,
        reason: "recipient required",
      });
      return NextResponse.json({
        ok: true,
        delivered: false,
        queued: true,
        id: queued.id,
        reason: queued.reason,
      });
    }
    // Telegram chat IDs are either a numeric (negative for groups) or
    // @username; reject obvious typos here so the failure surfaces with a
    // useful message instead of an opaque "telegram send failed" 502.
    // D-99: Telegram allows usernames 5-32 chars (and historically a few are
    // longer). Match Telegram's documented charset (letters, digits, _) and
    // a generous 5-64 length window.
    if (!/^-?\d+$/.test(recipient) && !/^@[A-Za-z0-9_]{5,64}$/.test(recipient)) {
      return NextResponse.json(
        { error: `recipient '${recipient}' is not a numeric chat id or @username` },
        { status: 400 },
      );
    }
    const r = await sendTelegram({ chatId: recipient, text, link });
    if (!r.ok) {
      return NextResponse.json(
        { ok: false, error: r.error ?? "telegram send failed" },
        { status: 502 },
      );
    }
    return NextResponse.json({ ok: true, messageId: r.messageId });
  }

  if (channel === "email") {
    if (text.length > EMAIL_NOTIFY_MAX_CHARS) {
      return NextResponse.json(
        { error: `body too long for email (max ${EMAIL_NOTIFY_MAX_CHARS} chars)` },
        { status: 413 },
      );
    }
    const to = await resolveEmailRecipients(body);
    if (!to || to.length === 0) {
      // Fail closed: operator must configure a recipient via body, env, or keychain.
      return NextResponse.json(
        {
          error:
            "no email recipient configured — set OPENCLAW_NOTIFY_EMAIL env var, " +
            "store an OPENCLAW_NOTIFY_EMAIL entry in macOS keychain, " +
            "or pass `to`/`recipient` in the request body",
        },
        { status: 503 },
      );
    }
    const subject = String(body.subject ?? "OpenClaw notification").trim().slice(0, SUBJECT_MAX_CHARS);
    const fullText = link ? `${text}\n\n${link}` : text;
    const r = await sendViaOutlook({ to, subject, body: fullText });
    if (!r.ok) {
      return NextResponse.json(
        { ok: false, error: r.error ?? "outlook send failed" },
        { status: 502 },
      );
    }
    const sentAt = new Date().toISOString();
    const messageId = r.messageId ?? randomUUID();
    await writeEmailOutboxAudit({
      to,
      subject,
      body: fullText,
      messageId,
      timestamp: sentAt,
    });
    try {
      const { appendEvent } = await import("@/server/audit");
      appendEvent({
        ts: Date.now(),
        kind: "email.notify",
        what: `email notification → ${to.join(", ")}`,
        actor: "claw",
        meta: { subject, messageId, recipients: to },
      });
    } catch {
      /* audit must not break notify */
    }
    return NextResponse.json({
      ok: true,
      channel: "email",
      messageId,
      sentAt,
      to,
    });
  }

  return NextResponse.json(
    { ok: false, error: `channel '${channel}' has no real send vendor wired` },
    { status: 501 },
  );
});
