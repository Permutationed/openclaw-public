import { NextResponse } from "next/server";
import { requireRouteAuth } from "@/lib/route-auth";
import { enqueueAndRoute } from "@/lib/x/gate";
import {
  readDrafts,
  readSettings,
  SettingsCorruptError,
  transitionDraft,
  updateDraft,
} from "@/lib/x-likes/store";
import { filterOne } from "@/lib/x-likes/filters";
import type { Draft } from "@/lib/x-likes/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET → list drafts.
 *   - default: pending + last-24h sent/rejected (for the VOICE UI)
 *   - ?status=pending|approved|sent|rejected|error → only that status
 */
export async function GET(req: Request) {
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  const url = new URL(req.url);
  const status = url.searchParams.get("status");

  const all = await readDrafts();
  let filtered: Draft[];
  if (status) {
    filtered = all.filter((d) => d.status === status);
  } else {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    filtered = all.filter((d) => {
      if (d.status === "pending" || d.status === "approved") return true;
      const ts =
        d.sentAt ?? d.rejectedAt ?? d.approvedAt ?? d.createdAt;
      return Date.parse(ts) >= cutoff;
    });
  }

  // Newest first.
  filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return NextResponse.json({ ok: true, drafts: filtered });
}

/** Allowed action strings — runtime enum used to validate body.action (fixes A5-1). */
const ALLOWED_ACTIONS = ["approve", "edit-and-approve", "reject"] as const;
type DraftAction = (typeof ALLOWED_ACTIONS)[number];

interface DraftActionBody {
  action?: string;
  id?: string;
  /** Required for edit-and-approve. */
  editedText?: string;
  /**
   * When set to "now", approve bypasses the queue/pacer and sends through
   * validate+caps+sender immediately (forceMode: "auto_post"). Default
   * (undefined) keeps the existing draft_only behavior so the X gate
   * preserves queue visibility for manual review.
   */
  priority?: "now";
}

function isAllowedAction(value: unknown): value is DraftAction {
  return typeof value === "string" && (ALLOWED_ACTIONS as readonly string[]).includes(value);
}

/** POST → approve | edit-and-approve | reject. */
export async function POST(req: Request) {
  // Browser-driven (VoiceSection): same-origin Origin is the right CSRF
  // defense. Approve / edit-and-approve are local draft decisions; public
  // publishing must stay behind the separate X gate/manual-send surface.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  const body = (await req.json().catch(() => ({}))) as DraftActionBody;

  if (!body.id || typeof body.id !== "string") {
    return NextResponse.json(
      { ok: false, error: "id (string) required" },
      { status: 400 },
    );
  }

  if (!isAllowedAction(body.action)) {
    return NextResponse.json(
      {
        ok: false,
        error: `action must be one of: ${ALLOWED_ACTIONS.join(", ")}`,
      },
      { status: 400 },
    );
  }
  const action: DraftAction = body.action;

  if (action === "reject") {
    // Conditional transition: reject only from pending. Prevents overwriting
    // sent/approved/error rows (fixes A5-3).
    const result = await transitionDraft(body.id, "pending", (d) => ({
      ...d,
      status: "rejected",
      rejectedAt: new Date().toISOString(),
    }));
    if (!result.ok) {
      if (result.reason === "not_found") {
        return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
      }
      return NextResponse.json(
        {
          ok: false,
          error: `cannot reject from status=${result.draft?.status}`,
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ ok: true, draft: result.draft });
  }

  // approve / edit-and-approve: server-side enforce VOICE on/off so a direct
  // API call can't bypass the UI toggle (fixes A5-4). Also fail closed if
  // settings.json is corrupt (fixes A5-5 from this entry point).
  let enabled: boolean;
  try {
    enabled = (await readSettings()).enabled;
  } catch (err) {
    if (err instanceof SettingsCorruptError) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "VOICE settings file is corrupt; refusing to approve. Re-toggle VOICE in the UI to rewrite settings.json.",
        },
        { status: 503 },
      );
    }
    throw err;
  }
  if (!enabled) {
    return NextResponse.json(
      { ok: false, error: "VOICE is OFF — flip the toggle to approve drafts" },
      { status: 409 },
    );
  }

  // Compute the text we're going to approve. For edit-and-approve we
  // re-run filterOne so an edited draft can't slip past the VOICE filters
  // (fixes A5-14). The X gate's own validator only enforces length, so the
  // mention/URL/hashtag check has to happen here.
  let textToSend: string;
  let editedText: string | undefined;
  if (action === "edit-and-approve") {
    if (typeof body.editedText !== "string" || !body.editedText.trim()) {
      return NextResponse.json(
        { ok: false, error: "editedText required for edit-and-approve" },
        { status: 400 },
      );
    }
    const filterResult = filterOne(body.editedText);
    if (!filterResult.ok) {
      return NextResponse.json(
        { ok: false, error: `edited text rejected: ${filterResult.reason}` },
        { status: 400 },
      );
    }
    textToSend = filterResult.text;
    editedText = filterResult.text;
  } else {
    // approve as-is. Read the current draft text and re-validate too — even
    // model-generated drafts could have been written before a filter was
    // tightened, and approve-time is the last gate.
    const all = await readDrafts();
    const draft = all.find((d) => d.id === body.id);
    if (!draft) {
      return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
    }
    if (draft.status !== "pending") {
      return NextResponse.json(
        { ok: false, error: `draft is ${draft.status}, not pending` },
        { status: 409 },
      );
    }
    const filterResult = filterOne(draft.text);
    if (!filterResult.ok) {
      return NextResponse.json(
        { ok: false, error: `draft rejected by filter: ${filterResult.reason}` },
        { status: 400 },
      );
    }
    textToSend = filterResult.text;
  }

  // Atomic claim: only the caller that wins the pending→approved transition
  // proceeds to enqueue. Concurrent approve calls on the same draft will
  // see wrong_status and 409 (fixes A5-2).
  const claim = await transitionDraft(body.id, "pending", (d) => ({
    ...d,
    status: "approved",
    approvedAt: new Date().toISOString(),
    editedText,
  }));
  if (!claim.ok) {
    if (claim.reason === "not_found") {
      return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
    }
    return NextResponse.json(
      {
        ok: false,
        error: `cannot approve from status=${claim.draft?.status}`,
      },
      { status: 409 },
    );
  }

  // Re-check VOICE settings AFTER the claim. There's a TOCTOU window
  // between the initial settings read and the claim where the user could
  // have toggled VOICE off. If so, reverse the claim and
  // refuse to send. We use updateDraft (no status gate) because we're the
  // only writer that has just claimed this row, so we know it's still
  // `approved` from our transition.
  let postClaimEnabled: boolean;
  try {
    postClaimEnabled = (await readSettings()).enabled;
  } catch (err) {
    if (err instanceof SettingsCorruptError) {
      await updateDraft(body.id, (d) => ({
        ...d,
        status: "error",
        errorMessage: "VOICE settings corrupted between approval and send",
      }));
      return NextResponse.json(
        {
          ok: false,
          error:
            "VOICE settings file became corrupt between approval and send — draft marked error",
        },
        { status: 503 },
      );
    }
    throw err;
  }
  if (!postClaimEnabled) {
    await updateDraft(body.id, (d) => ({
      ...d,
      status: "pending",
      approvedAt: undefined,
      editedText: undefined,
    }));
    return NextResponse.json(
      {
        ok: false,
        error: "VOICE was turned OFF between approval and send — draft returned to pending",
      },
      { status: 409 },
    );
  }

  // Hand off to the X gate. Default = draft_only (queue visibility for
  // manual review). priority:"now" bypasses the pacer and runs the full
  // validate+caps+sender chain immediately via auto_post.
  const forceMode = body.priority === "now" ? "auto_post" : "draft_only";
  // Catch any thrown error from the gate so the draft doesn't stay
  // stranded in `approved` after a vendor exception. The gate's own send
  // path now normalizes vendor exceptions, but defense-in-depth here
  // covers anything unexpected (e.g., disk error in queue rewrite) [C-3].
  let outcome: Awaited<ReturnType<typeof enqueueAndRoute>>;
  try {
    outcome = await enqueueAndRoute({
      body: textToSend,
      kind: "post",
      forceMode,
    });
  } catch (err) {
    await updateDraft(body.id, (d) => ({
      ...d,
      status: "error",
      errorMessage: `gate threw: ${(err as Error).message ?? String(err)}`,
    }));
    return NextResponse.json(
      {
        ok: false,
        error: `gate threw before completing: ${(err as Error).message ?? String(err)}`,
      },
      { status: 502 },
    );
  }

  // Reflect outcome back into drafts.jsonl so the UI shows the right state.
  // We use updateDraft (no status gate) here because the row is already in
  // a transitional state we just assigned and we always want to record the
  // gate's result.
  const finalDraft = await updateDraft(body.id, (d) => {
    if (outcome.outcome === "auto_sent") {
      return {
        ...d,
        status: "sent",
        xQueueId: outcome.item.id,
        sentAt: outcome.item.sentAt ?? new Date().toISOString(),
        postedTweetId: outcome.item.postedTweetId,
        postedUrl: outcome.item.postedUrl,
      };
    }
    if (outcome.outcome === "auto_failed" || outcome.outcome === "denied") {
      return {
        ...d,
        status: "error",
        xQueueId: outcome.item.id,
        errorMessage: outcome.message ?? outcome.item.errorMessage,
      };
    }
    if (outcome.outcome === "paused") {
      return {
        ...d,
        status: "error",
        errorMessage: outcome.message ?? "X channel is paused",
      };
    }
    if (outcome.outcome === "pending_approval") {
      return {
        ...d,
        status: "pending_approval",
        xQueueId: outcome.item.id,
      };
    }
    return { ...d, xQueueId: outcome.item.id };
  });

  // ok=true on the success outcome for the chosen mode: draft_kept for
  // draft_only, auto_sent for auto_post (priority:"now").
  const okOutcome =
    forceMode === "auto_post"
      ? outcome.outcome === "auto_sent"
      : outcome.outcome === "draft_kept";
  return NextResponse.json({
    ok: okOutcome,
    draft: finalDraft,
    outcome,
  });
}
