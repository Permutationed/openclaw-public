import { NextResponse } from "next/server";
import { promises as fs } from "node:fs";
import { requireRouteAuth } from "@/lib/route-auth";
import { enqueueAndRoute, startOfTodayUtcIso } from "@/lib/x/gate";
import type { GateOutcome } from "@/lib/x/gate";
import {
  addMutedKeyword,
  getPending,
  readAll,
  REPLIES_FILE,
  setSuggestionStatus,
  transitionSuggestion,
  updateSuggestion,
} from "@/lib/x/replies";
import type { ReplySuggestion } from "@/lib/x/replies";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PENDING_CAP = 50;

export async function GET(req: Request) {
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;

  const pending = await getPending(PENDING_CAP);
  const cutoff = startOfTodayUtcIso();
  const sentToday = await countSentToday(cutoff);

  return NextResponse.json({
    ok: true,
    pending,
    sentToday,
    awaiting: pending.length,
  });
}

/**
 * BUG_AUDIT #057 — Count today's sent rows by line-streaming the JSONL
 * directly instead of `readAll()`-ing the entire file into memory and
 * filtering in JS. With a long history, the dashboard's ~5s poll
 * scaled O(n) per call; this keeps it cheap as history grows.
 *
 * The replies store (lib/x/replies.ts, Plan-B-owned) is intentionally
 * not modified — the streaming read happens here in the route handler
 * via the exported `REPLIES_FILE` path.
 *
 * Substring prefilter (`"status":"sent"`) avoids JSON.parse on rows
 * that can't possibly match. JSON.parse only runs on candidate rows.
 * Torn lines (mid-write crashes) are silently skipped.
 */
async function countSentToday(cutoff: string): Promise<number> {
  const path = REPLIES_FILE();
  let count = 0;
  try {
    const handle = await fs.open(path, "r");
    try {
      const stream = handle.createReadStream({ encoding: "utf8" });
      let buffer = "";
      for await (const chunk of stream) {
        buffer += chunk;
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (!line.trim()) continue;
          if (!line.includes('"status":"sent"')) continue;
          try {
            const row = JSON.parse(line) as { status?: string; sentAt?: string };
            if (row.status === "sent" && (row.sentAt ?? "") >= cutoff) count += 1;
          } catch { /* torn line; skip */ }
        }
      }
      if (buffer.trim() && buffer.includes('"status":"sent"')) {
        try {
          const row = JSON.parse(buffer) as { status?: string; sentAt?: string };
          if (row.status === "sent" && (row.sentAt ?? "") >= cutoff) count += 1;
        } catch { /* torn tail; skip */ }
      }
    } finally {
      await handle.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  return count;
}

const ALLOWED_ACTIONS = ["send", "skip", "edit", "mute-keyword"] as const;
type RepliesAction = (typeof ALLOWED_ACTIONS)[number];

interface RepliesActionBody {
  action?: string;
  id?: string;
  editedText?: string;
  keyword?: string;
}

function isAllowedAction(value: unknown): value is RepliesAction {
  return typeof value === "string" && (ALLOWED_ACTIONS as readonly string[]).includes(value);
}

export async function POST(req: Request) {
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;

  const body = (await req.json().catch(() => ({}))) as RepliesActionBody;

  if (!isAllowedAction(body.action)) {
    return NextResponse.json(
      {
        ok: false,
        error: `action must be one of: ${ALLOWED_ACTIONS.join(", ")}`,
      },
      { status: 400 },
    );
  }
  const action: RepliesAction = body.action;

  if (action === "mute-keyword") {
    const keyword = typeof body.keyword === "string" ? body.keyword.trim() : "";
    if (!keyword) {
      return NextResponse.json(
        { ok: false, error: "keyword (non-empty string) required" },
        { status: 400 },
      );
    }
    await addMutedKeyword(keyword);
    return NextResponse.json({ ok: true });
  }

  // The remaining actions all need an id.
  if (!body.id || typeof body.id !== "string") {
    return NextResponse.json(
      { ok: false, error: "id (string) required" },
      { status: 400 },
    );
  }
  const id = body.id;

  if (action === "skip") {
    const updated = await setSuggestionStatus(id, "skipped");
    if (!updated) {
      return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true, suggestion: updated });
  }

  if (action === "edit") {
    const editedText =
      typeof body.editedText === "string" ? body.editedText.trim() : "";
    if (!editedText) {
      return NextResponse.json(
        { ok: false, error: "editedText (non-empty string) required" },
        { status: 400 },
      );
    }
    const updated = await updateSuggestion(id, (s) => ({
      ...s,
      suggestedReply: editedText,
    }));
    if (!updated) {
      return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true, suggestion: updated });
  }

  // action === "send"
  //
  // Two-phase pattern (BUG-C-10):
  //   1. Atomically transition pending → sending. Concurrent racers see
  //      `wrong_status` and 409 — only ONE caller proceeds to the gate.
  //   2. Hand to `enqueueAndRoute`, then map `outcome.outcome` to a
  //      terminal suggestion status (BUG-C-11). The previous code blindly
  //      wrote `sent` whenever the gate didn't throw, masking
  //      denied/paused/auto_failed outcomes as success.
  const editedText =
    typeof body.editedText === "string" && body.editedText.trim().length > 0
      ? body.editedText.trim()
      : undefined;

  const claim = await transitionSuggestion(id, "pending", (s) => ({
    ...s,
    status: "sending",
    // Stamp the edit at claim time so a crash between claim and gate-call
    // leaves the on-disk record consistent with what we'd send.
    suggestedReply: editedText ?? s.suggestedReply,
  }));
  if (!claim.ok) {
    if (claim.reason === "not_found") {
      return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
    }
    // wrong_status — either already-sent/skipped/error from a previous run,
    // OR a concurrent racer already claimed pending → sending.
    return NextResponse.json(
      {
        ok: false,
        error: `cannot send from status=${claim.suggestion?.status ?? "unknown"}`,
      },
      { status: 409 },
    );
  }

  const target = claim.suggestion;
  const text = target.suggestedReply;

  let outcome: GateOutcome;
  try {
    outcome = await enqueueAndRoute({
      kind: "reply",
      body: text,
      replyToUrl: target.originalUrl,
    });
  } catch (err) {
    // Vendor/gate threw before producing a structured outcome. Roll
    // `sending` forward to `error` so the user sees the failure and the
    // row doesn't get stuck in the transient claim state.
    // M21 fix: this is a downstream/gate failure, so map to HTTP 502 instead
    // of an `{ok:false}` body inside a 200.
    const message = (err as Error).message;
    await setSuggestionStatus(id, "error", message);
    return NextResponse.json({ ok: false, error: message }, { status: 502 });
  }

  const updated = await applyOutcomeStatus(id, outcome);
  const ok =
    outcome.outcome === "auto_sent" ||
    outcome.outcome === "approved_sent" ||
    outcome.outcome === "draft_kept" ||
    outcome.outcome === "pending_approval";
  if (!ok) {
    return NextResponse.json(
      {
        ok: false,
        error: outcome.message ?? `gate outcome=${outcome.outcome}`,
        suggestion: updated,
        outcome,
      },
      { status: 409 },
    );
  }
  return NextResponse.json({ ok: true, suggestion: updated, outcome });
}

/**
 * Map a `GateOutcome` to the appropriate suggestion status (BUG-C-11):
 *
 * - `auto_sent` / `approved_sent`: send succeeded → "sent"
 * - `draft_kept`: pipeline is in draft_only mode; the user's tap created a
 *   real queue draft and our job here is done → "sent" (the draft itself
 *   lives in the queue with status=queued; the suggestion is no longer
 *   pending)
 * - `pending_approval`: approval mode; the gate kicked off a Telegram
 *   prompt and will land in sent.jsonl asynchronously. Leave the
 *   suggestion in `sending` so we don't prematurely declare success
 *   before the human has actually approved.
 * - `denied` / `paused` / `auto_failed`: the gate refused to send → "error"
 *   with `outcome.message` as errorMessage.
 */
async function applyOutcomeStatus(
  id: string,
  outcome: GateOutcome,
): Promise<ReplySuggestion | null> {
  switch (outcome.outcome) {
    case "auto_sent":
    case "approved_sent":
    case "draft_kept":
      return setSuggestionStatus(id, "sent");
    case "pending_approval": {
      // Leave the suggestion at "sending" until approval resolves. We
      // already wrote "sending" during the atomic claim, so re-read rather
      // than re-write.
      const all = await readAll();
      return all.find((s) => s.id === id) ?? null;
    }
    case "denied":
    case "paused":
    case "auto_failed":
      return setSuggestionStatus(
        id,
        "error",
        outcome.message ?? `gate ${outcome.outcome}`,
      );
    default: {
      // Defensive — if the GateOutcome union grows, fail closed by marking
      // error rather than silently swallowing into "sent".
      const exhaustive: never = outcome.outcome;
      return setSuggestionStatus(
        id,
        "error",
        `unhandled gate outcome: ${String(exhaustive)}`,
      );
    }
  }
}
