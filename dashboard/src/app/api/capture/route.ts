import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getKG } from "@/lib/mem0";
import { getAudit } from "@/lib/audit-log";
import { ensureBooted } from "@/server/boot";
import { appendEvent, type AuditActor } from "@/server/audit";
import { bugToFix } from "@/lib/flows/bug-to-fix";
import { withRouteAuth } from "@/lib/route-auth";
import type { Actor, ActionType, SessionEvent } from "@/lib/types";

const MAX_CAPTURE_BYTES = 64 * 1024;

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID_ACTORS: ReadonlySet<Actor> = new Set<Actor>([
  "user",
  "agent",
  "claude-code",
  "codex",
  "cron",
  "system",
]);

const VALID_ACTIONS: ReadonlySet<ActionType> = new Set<ActionType>([
  "message",
  "tool_call",
  "tool_result",
  "channel_send",
  "file_write",
  "decision",
  "session_start",
]);

interface CaptureBody {
  text?: unknown;
  kind?: unknown;
  payload?: unknown;
  actor?: unknown;
  actionType?: unknown;
  sessionId?: unknown;
  timestamp?: unknown;
  /**
   * Opt-in: when true (and the heuristic detects a bug), kick off the
   * `bug_to_fix` flow which spawns Claude Code in a workspace and may
   * open a PR. Default false so that mutating side-effects require an
   * explicit caller intent on top of authentication.
   */
  triggerBugToFix?: unknown;
}

// bug_to_fix additionally requires explicit `triggerBugToFix: true` so noisy
// authenticated callers don't fire claude runs.
export const POST = withRouteAuth(async (req) => {
  // Cap body size before parsing to defeat OOM via giant text payloads.
  // When Content-Length is present, reject early without buffering the body.
  // When it's absent (some test fixtures, chunked encodings), fall through to
  // the post-read text-length check below.
  const clHeader = req.headers.get("content-length");
  if (clHeader) {
    const cl = Number(clHeader);
    if (!Number.isFinite(cl) || cl < 0) {
      return NextResponse.json(
        { ok: false, error: "invalid Content-Length" },
        { status: 400 },
      );
    }
    if (cl > MAX_CAPTURE_BYTES) {
      return NextResponse.json(
        { ok: false, error: `body too large (${cl} > ${MAX_CAPTURE_BYTES})` },
        { status: 413 },
      );
    }
  }

  await ensureBooted();
  // When Content-Length is missing (chunked encoding), stream the body and
  // abort early when the running byte count exceeds the cap, so callers
  // can't bypass MAX_CAPTURE_BYTES by omitting the header.
  let raw: string;
  if (clHeader) {
    raw = await req.text();
    if (raw.length > MAX_CAPTURE_BYTES) {
      return NextResponse.json(
        { ok: false, error: `body too large (>${MAX_CAPTURE_BYTES})` },
        { status: 413 },
      );
    }
  } else {
    if (!req.body) {
      raw = "";
    } else {
      const reader = req.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let total = 0;
      let acc = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > MAX_CAPTURE_BYTES) {
            try { await reader.cancel(); } catch { /* ignore */ }
            return NextResponse.json(
              { ok: false, error: `body too large (>${MAX_CAPTURE_BYTES})` },
              { status: 413 },
            );
          }
          acc += decoder.decode(value, { stream: true });
        }
        acc += decoder.decode();
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
      raw = acc;
    }
  }
  let body: CaptureBody;
  try {
    body = JSON.parse(raw) as CaptureBody;
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid JSON body" },
      { status: 400 },
    );
  }

  const legacyText =
    typeof body.kind === "string"
      ? `${body.kind} ${JSON.stringify(body.payload ?? {})}`
      : "";
  const text = typeof body.text === "string" ? body.text : legacyText;
  if (text.length > MAX_CAPTURE_BYTES) {
    return NextResponse.json(
      { ok: false, error: "text too large" },
      { status: 413 },
    );
  }
  if (!text.trim()) {
    return NextResponse.json(
      { ok: false, error: "missing or empty `text`" },
      { status: 400 },
    );
  }

  const actor: Actor =
    typeof body.actor === "string" && VALID_ACTORS.has(body.actor as Actor)
      ? (body.actor as Actor)
      : "user";
  const actionType: ActionType =
    typeof body.actionType === "string" &&
    VALID_ACTIONS.has(body.actionType as ActionType)
      ? (body.actionType as ActionType)
      : "message";

  const sessionId =
    typeof body.sessionId === "string" && body.sessionId.length > 0
      ? body.sessionId
      : "manual";
  const timestamp =
    typeof body.timestamp === "string" && !Number.isNaN(Date.parse(body.timestamp))
      ? body.timestamp
      : new Date().toISOString();
  const eventId = randomUUID();

  // D-91: Track per-store success so the response can surface partial failures
  // instead of silently returning ok=true when only some downstream stores
  // received the event.
  const stores: { kg: boolean; audit: boolean; events: boolean } = {
    kg: false,
    audit: false,
    events: false,
  };

  try {
    await getKG().add(text, {
      actor,
      actionType,
      sessionId,
      timestamp,
      eventId,
    });
    stores.kg = true;
  } catch (err) {
    console.warn("[capture] kg.add failed:", (err as Error).message);
  }

  try {
    const ev: SessionEvent = {
      id: eventId,
      sessionId,
      parentId: null,
      timestamp,
      actor,
      actionType,
      text,
      raw: { source: "capture-api", text, actor, actionType, sessionId },
    };
    getAudit().record(ev);
    stores.audit = true;
  } catch (err) {
    console.warn("[capture] audit.record failed:", (err as Error).message);
  }

  try {
    // D-87: Reserve perm.* kind prefix to internal callers so chats can't
    // synthesize fake permission events. Caller-supplied kinds matching the
    // prefix are coerced to a generic "capture" kind.
    const requestedKind = typeof body.kind === "string" ? body.kind : "capture";
    const safeKind = requestedKind.startsWith("perm.") ? "capture" : requestedKind;
    appendEvent({
      ts: Number.isFinite(Date.parse(timestamp)) ? Date.parse(timestamp) : Date.now(),
      kind: safeKind,
      what: text,
      actor: auditActor(actor),
      meta:
        body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
          ? (body.payload as Record<string, unknown>)
          : { sessionId, actionType, eventId },
    });
    stores.events = true;
  } catch (err) {
    console.warn("[capture] audit event append failed:", (err as Error).message);
  }

  // Fan-out: only kick the bug_to_fix flow when the caller EXPLICITLY opts
  // in via `triggerBugToFix: true`. The heuristic is otherwise too eager
  // (the strings "doesn't work" / "not working" / "regression" / "BUG:"
  // appear in plenty of legitimate captures) and the side effect is
  // expensive (full Claude Code run + PR open).
  if (body.triggerBugToFix === true && looksLikeBug(text, actionType)) {
    void bugToFix({
      bugText: text,
      workspace: undefined,
    }).catch((err) => {
      console.warn("[capture] bug_to_fix failed:", (err as Error).message);
    });
  }

  // A#10: if any required persistence store failed, surface ok:false with
  // a 502 instead of silently reporting success. KG, audit, and the events
  // log are all required-best-effort persistence layers — losing all of
  // them means the capture was effectively dropped, and the caller MUST
  // know so it can retry. (We still report partial success in `stores` so
  // the caller can see exactly what landed where.)
  const failedStores = (Object.entries(stores) as Array<[keyof typeof stores, boolean]>)
    .filter(([, ok]) => !ok)
    .map(([k]) => k);
  if (failedStores.length === Object.keys(stores).length) {
    return NextResponse.json(
      {
        ok: false,
        error: `capture not persisted: all stores failed (${failedStores.join(", ")})`,
        eventId,
        sessionId,
        timestamp,
        stores,
      },
      { status: 502 },
    );
  }
  if (failedStores.length > 0) {
    return NextResponse.json(
      {
        ok: false,
        error: `capture partially persisted: ${failedStores.join(", ")} failed`,
        eventId,
        sessionId,
        timestamp,
        stores,
        failedStores,
      },
      { status: 207 },
    );
  }
  return NextResponse.json({ ok: true, eventId, sessionId, timestamp, stores });
});

function auditActor(actor: Actor): AuditActor {
  if (actor === "user" || actor === "cron" || actor === "system") return actor;
  return "system";
}

function looksLikeBug(text: string, actionType: ActionType): boolean {
  if (actionType === "tool_result" || actionType === "tool_call") return false;
  const t = text.trim().toLowerCase();
  if (t.startsWith("bug:") || t.startsWith("bug ")) return true;
  if (
    t.includes("doesn't work") ||
    t.includes("not working") ||
    t.includes("regression")
  ) {
    return true;
  }
  return false;
}
