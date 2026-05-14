import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { ensureBooted } from "@/server/boot";
import { getAudit } from "@/lib/audit-log";
import { getKG } from "@/lib/mem0";
import { sendTelegram } from "@/lib/channels/telegram";
import { sendViaOutlook } from "@/lib/channels/email";
import { writeEmailOutboxAudit } from "@/lib/channels/email-audit";
import { gatedSendExistingItem } from "@/lib/x/gate";
import { withRouteAuth } from "@/lib/route-auth";
import {
  readQueue,
  readSent,
  appendQueue,
  appendSent,
  rewriteQueueLocked,
  withQueueLock,
  type QueueChannel,
  type QueueItem,
} from "@/lib/pacer/queue";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID = new Set<QueueChannel>(["x", "linkedin", "email", "telegram"]);

interface EmailQueueBody {
  to?: unknown;
  cc?: unknown;
  bcc?: unknown;
  recipient?: unknown;
  subject?: unknown;
  body?: unknown;
}

async function paramsChannel(
  ctx: { params: Promise<{ channel: string }> } | { params: { channel: string } },
): Promise<QueueChannel | null> {
  const p = "then" in (ctx.params as object)
    ? await (ctx.params as Promise<{ channel: string }>)
    : (ctx.params as { channel: string });
  const c = String(p.channel || "").toLowerCase();
  return VALID.has(c as QueueChannel) ? (c as QueueChannel) : null;
}

function coerceEmailList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === "string") {
    return value.split(",").map((v) => v.trim()).filter(Boolean);
  }
  return [];
}

export const GET = withRouteAuth(async (
  _req: Request,
  ctx: { params: Promise<{ channel: string }> },
) => {
  // GET exposes queue + sent contents (recipients, bodies). Same auth class
  // as the mutating routes — local processes without a bearer should not
  // be able to scrape the channel queues.
  await ensureBooted();
  const channel = await paramsChannel(ctx);
  if (!channel) return NextResponse.json({ error: "unknown channel" }, { status: 404 });
  const queue = readQueue(channel);
  const sent = readSent(channel);
  return NextResponse.json({ channel, queue, sent });
});

export const POST = withRouteAuth(async (
  req: Request,
  ctx: { params: Promise<{ channel: string }> },
) => {
  await ensureBooted();
  const channel = await paramsChannel(ctx);
  if (!channel) return NextResponse.json({ error: "unknown channel" }, { status: 404 });
  let body: Partial<QueueItem>;
  try {
    body = (await req.json()) as Partial<QueueItem>;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (!body || typeof body.body !== "string" || !body.body.trim()) {
    return NextResponse.json({ error: "body required" }, { status: 400 });
  }

  if (channel === "email") {
    const emailBody = body as EmailQueueBody;
    const payload = {
      to: coerceEmailList(emailBody.to ?? emailBody.recipient),
      cc: coerceEmailList(emailBody.cc),
      bcc: coerceEmailList(emailBody.bcc),
      subject: String(emailBody.subject ?? ""),
      body: String(emailBody.body ?? ""),
    };
    // BUG_AUDIT #010: reject sends with zero recipients before invoking
    // Outlook. coerceEmailList silently produces [] for missing/empty
    // input; the downstream sender used to accept that.
    if (
      payload.to.length === 0 &&
      payload.cc.length === 0 &&
      payload.bcc.length === 0
    ) {
      return NextResponse.json(
        { error: "at least one recipient required (to/cc/bcc)" },
        { status: 400 },
      );
    }
    const result = await sendViaOutlook(payload);
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error ?? "outlook send failed", channel: "email" },
        { status: 502 },
      );
    }
    const sentAt = new Date().toISOString();
    const messageId = result.messageId ?? randomUUID();
    await writeEmailOutboxAudit({
      messageId,
      timestamp: sentAt,
      to: payload.to,
      cc: payload.cc,
      bcc: payload.bcc,
      subject: payload.subject,
      body: payload.body,
    });
    return NextResponse.json({ ok: true, messageId, sentAt, channel: "email" });
  }

  // For X channel, force the item to look like an XQueueItem rather than
  // a generic manual queue entry. Since A1-2's fix routes ALL X sends
  // through the gate, items missing `kind` would skip daily caps and items
  // with vendor `manual` would default to Postiz in sendForVendor — both
  // POSTFIX-A1-1 hazards. Default `kind` to "post" (or "reply" if a
  // replyToUrl is provided) and validate the vendor against XSender.
  let resolvedKind: "post" | "reply" | undefined;
  let resolvedVendor: string;
  let resolvedReplyToUrl: string | undefined;
  if (channel === "x") {
    const replyToUrlRaw =
      typeof (body as { replyToUrl?: unknown }).replyToUrl === "string"
        ? (body as { replyToUrl: string }).replyToUrl.trim()
        : undefined;
    resolvedKind =
      (body as { kind?: unknown }).kind === "reply" || replyToUrlRaw
        ? "reply"
        : "post";
    if (resolvedKind === "reply") {
      // Validate the reply target at enqueue time — saving an unparseable
      // URL means the gate would reject the send later, but the user
      // would think the queue had a valid reply. Plus the previous
      // version of this route stripped `replyToUrl` entirely, so even
      // valid replies failed at send time.
      const { tweetIdFromUrl } = await import("@/lib/channels/x");
      if (!replyToUrlRaw) {
        return NextResponse.json(
          { error: "replyToUrl required when kind === 'reply'" },
          { status: 400 },
        );
      }
      if (!tweetIdFromUrl(replyToUrlRaw)) {
        return NextResponse.json(
          {
            error: `replyToUrl must contain a valid /status/<id> segment (got: ${replyToUrlRaw})`,
          },
          { status: 400 },
        );
      }
      resolvedReplyToUrl = replyToUrlRaw;
    }
    const vendorRaw = String(body.vendor ?? "").toLowerCase();
    if (vendorRaw === "browser" || vendorRaw === "postiz") {
      resolvedVendor = vendorRaw;
    } else {
      // Use whatever the X mode currently has selected. Avoid hard-coding
      // a default here so flips of `/x-sender` are honored.
      const { loadMode } = await import("@/lib/x/mode");
      resolvedVendor = (await loadMode()).activeSender;
    }
  } else {
    resolvedVendor = String(body.vendor ?? "manual");
  }
  const item: QueueItem = {
    id: randomUUID(),
    recipient: String(body.recipient ?? resolvedReplyToUrl ?? ""),
    subject: body.subject ? String(body.subject) : undefined,
    body: String(body.body),
    vendor: resolvedVendor,
    status: "queued",
    createdAt: new Date().toISOString(),
    ...(resolvedKind ? { kind: resolvedKind } : {}),
    // Persist the reply target so the X gate can validate it again at
    // send time and find a tweet ID.
    ...(resolvedReplyToUrl ? { replyToUrl: resolvedReplyToUrl } : {}),
  } as QueueItem;
  await appendQueue(channel, item);
  try {
    getAudit().record({
      id: `channel:${channel}:queue:${item.id}`,
      sessionId: `channel-${channel}`,
      parentId: null,
      timestamp: item.createdAt,
      actor: "user",
      actionType: "decision",
      text: `queued ${channel} → ${item.recipient || "(broadcast)"}: ${item.body.slice(0, 200)}`,
      raw: item,
    });
    void getKG()
      .add(
        `[${channel}] queued to ${item.recipient || "(broadcast)"}: ${item.body.slice(0, 400)}`,
        {
          sessionId: `channel-${channel}`,
          actor: "user",
          actionType: "decision",
          timestamp: item.createdAt,
          eventId: `channel:${channel}:queue:${item.id}`,
        },
      )
      .catch(() => undefined);
  } catch {
    /* swallow */
  }
  return NextResponse.json({ ok: true, item });
});

export const PATCH = withRouteAuth(async (
  req: Request,
  ctx: { params: Promise<{ channel: string }> },
) => {
  await ensureBooted();
  const channel = await paramsChannel(ctx);
  if (!channel) return NextResponse.json({ error: "unknown channel" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { id?: unknown; action?: unknown };

  // li-outbound BUG #22: validate action against the exact allowed values
  // before any I/O — falling through to the send path on a typo'd action is
  // worse than rejecting it.
  const action = body.action;
  if (action !== "send" && action !== "delete") {
    return NextResponse.json(
      { error: `invalid action '${String(action)}', must be 'send' or 'delete'` },
      { status: 400 },
    );
  }
  const id = typeof body.id === "string" ? body.id : "";
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

  // For channel === "x" (any vendor), defer to the X gate which owns its
  // own queue mutations. Don't hold withQueueLock around the gate call —
  // the gate reacquires the same lock internally and would deadlock.
  if (channel === "x") {
    const queue = readQueue(channel);
    const item = queue.find((i) => i.id === id);
    if (!item) return NextResponse.json({ error: "not found" }, { status: 404 });

    if (action === "delete") {
      return await withQueueLock(channel, async () => {
        const live = readQueue(channel);
        const lidx = live.findIndex((i) => i.id === id);
        if (lidx < 0) return NextResponse.json({ error: "not found" }, { status: 404 });
        live.splice(lidx, 1);
        await rewriteQueueLocked(channel, live);
        return NextResponse.json({ ok: true });
      });
    }

    // ALL X sends route through the gate (both postiz and browser).
    const outcome = await gatedSendExistingItem(id);
    if (!outcome) {
      return NextResponse.json({ error: "item not found in queue" }, { status: 404 });
    }
    if (
      outcome.outcome === "paused" ||
      outcome.outcome === "draft_kept" ||
      outcome.outcome === "auto_failed"
    ) {
      return NextResponse.json(
        { ok: false, outcome: outcome.outcome, message: outcome.message, item: outcome.item },
        { status: 409 },
      );
    }
    return NextResponse.json({
      ok: true,
      outcome: outcome.outcome,
      item: outcome.item,
      message: outcome.message,
    });
  }

  // Non-X channels: per-channel lock serializes pacer worker, source adapters, and this route on queue.jsonl.
  return await withQueueLock(channel, async () => {
    const queue = readQueue(channel);
    const idx = queue.findIndex((i) => i.id === id);
    if (idx < 0) return NextResponse.json({ error: "not found" }, { status: 404 });
    const item = queue[idx];

    if (action === "delete") {
      queue.splice(idx, 1);
      await rewriteQueueLocked(channel, queue);
      return NextResponse.json({ ok: true });
    }

    // Atomically remove from queue BEFORE vendor I/O so a concurrent request
    // can't see the same queued item. On vendor failure, push an "error"
    // record into sent.jsonl with the failure detail.
    queue.splice(idx, 1);
    await rewriteQueueLocked(channel, queue);

    if (channel === "telegram") {
      const r = await sendTelegram({
        chatId: item.recipient,
        text: item.body,
      });
      if (!r.ok) {
        const errored: QueueItem = {
          ...item,
          status: "error",
          errorMessage: r.error ?? "telegram send failed",
          sentAt: new Date().toISOString(),
        };
        await appendSent(channel, errored);
        return NextResponse.json(
          { ok: false, error: r.error ?? "telegram send failed", item: errored },
          { status: 502 },
        );
      }
      const sent: QueueItem = {
        ...item,
        status: "sent",
        sentAt: new Date().toISOString(),
      };
      await appendSent(channel, sent);
      return NextResponse.json({ ok: true, item: sent, messageId: r.messageId });
    }

    // Non-wired vendors: mark sent so the user has a manual-send tracking
    // surface (copy-paste flow into the destination app).
    const sent: QueueItem = {
      ...item,
      status: "sent",
      sentAt: new Date().toISOString(),
    };
    await appendSent(channel, sent);
    return NextResponse.json({
      ok: true,
      message:
        "marked sent — vendor not wired yet, paste it manually in the destination app",
      item: sent,
    });
  });
});
