import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { openLeadsDb } from "@/lib/leads/db";
import { resolveLeadsDbPath } from "@/lib/leads/db-path";
import { appendEvent } from "@/server/audit";
import {
  draftEmailReply,
  DailyCapExceededError,
} from "@/lib/email/ai-draft";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface DraftBody {
  threadId?: unknown;
  threadText?: unknown;
  instructions?: unknown;
}

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();

  // BUG_AUDIT #077: cap the inbound body and per-field lengths. Without
  // this, a single POST can put unbounded thread text in front of the
  // Bedrock model and burn budget.
  const MAX_BODY_BYTES = 256 * 1024;
  const MAX_THREAD_CHARS = 60_000;
  const MAX_INSTR_CHARS = 4_000;
  const MAX_THREAD_ID_CHARS = 256;
  const { boundedJsonBody } = await import("@/lib/route-helpers");
  const parsed = await boundedJsonBody<DraftBody>(
    req,
    MAX_BODY_BYTES,
    (x): x is DraftBody => !!x && typeof x === "object" && !Array.isArray(x),
  );
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  const body = parsed.body;
  const threadText =
    typeof body.threadText === "string" ? body.threadText.trim() : "";
  if (!threadText) {
    return NextResponse.json({ error: "threadText required" }, { status: 400 });
  }
  if (threadText.length > MAX_THREAD_CHARS) {
    return NextResponse.json(
      { error: `threadText too long (max ${MAX_THREAD_CHARS} chars)` },
      { status: 413 },
    );
  }
  const threadId =
    typeof body.threadId === "string" && body.threadId.length <= MAX_THREAD_ID_CHARS
      ? body.threadId
      : undefined;
  const instructions =
    typeof body.instructions === "string" && body.instructions.trim()
      ? body.instructions.trim().slice(0, MAX_INSTR_CHARS)
      : undefined;

  const db = openLeadsDb(resolveLeadsDbPath());
  try {
    const result = await draftEmailReply(
      { thread: { text: threadText, id: threadId }, instructions },
      { db },
    );
    // B-6: best-effort audit — the draft is already complete (and
    // Bedrock spend recorded); a failed audit JSONL must not surface
    // as a 500 "draft generation failed".
    try {
      appendEvent({
        ts: Date.now(),
        kind: "email.ai_draft",
        what: `drafted email reply${threadId ? ` for ${threadId}` : ""}`,
        actor: "user",
        meta: {
          threadId,
          modelId: result.modelId,
          costUsd: result.costUsd,
        },
      });
    } catch (auditErr) {
      console.warn(
        "[email/draft] audit append failed:",
        (auditErr as Error).message,
      );
    }
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof DailyCapExceededError) {
      return NextResponse.json(
        { error: "daily AI draft cap reached" },
        { status: 429 },
      );
    }
    console.warn("[email/draft] generation failed:", (err as Error).message);
    return NextResponse.json(
      { error: "draft generation failed" },
      { status: 500 },
    );
  } finally {
    db.close();
  }
});
