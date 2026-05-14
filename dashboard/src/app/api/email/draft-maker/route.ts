/**
 * POST /api/email/draft-maker
 *
 * Front door for the new email page's "Draft with AI" surface. Validates
 * the body, opens the leads sqlite DB (cost-ledger lives there),
 * invokes the DraftMaker pipeline (Hyper grounding + calendar +
 * Bedrock-Claude), and returns a DraftResponse plus a draftId so the
 * frontend can later request edits.
 */

import { NextResponse } from "next/server";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { env, getLambdaApiKey } from "@/lib/env";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { openLeadsDb } from "@/lib/leads/db";
import { appendEvent } from "@/server/audit";
import {
  DraftAlreadyHandledError,
  makeDraft,
  type DraftRequest,
} from "@/lib/email/draft-maker";
import { DailyCapExceededError } from "@/lib/email/ai-draft";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// BUG_AUDIT #008: 64KB cap on the inbound body. Prompts for the
// draft maker are human-authored even when verbose; 64KB is plenty
// of room for a long instruction + the four optional metadata
// fields. Stops a single caller from buffering MB-scale payloads
// before the leads sqlite handle is opened.
const MAX_DRAFT_MAKER_BODY = 64 * 1024;

interface RawBody {
  prompt?: unknown;
  fromAccount?: unknown;
  threadId?: unknown;
  recipientEmail?: unknown;
  recipientName?: unknown;
}

function badRequest(error: string): Response {
  return NextResponse.json({ error }, { status: 400 });
}

function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();

  const parsed = await boundedJsonBody<RawBody>(req, MAX_DRAFT_MAKER_BODY);
  if (!parsed.ok) {
    return NextResponse.json(
      { error: parsed.error },
      { status: parsed.status },
    );
  }
  const raw = parsed.body;

  const prompt = asNonEmptyString(raw.prompt);
  if (!prompt) return badRequest("prompt is required");
  if (!env.LAMBDA_BASE_URL) {
    return NextResponse.json(
      { error: "LLM unconfigured: set LAMBDA_BASE_URL" },
      { status: 503 },
    );
  }
  if (!getLambdaApiKey()) {
    return NextResponse.json(
      { error: "LLM unconfigured: set LAMBDA_API_KEY" },
      { status: 503 },
    );
  }

  const draftReq: DraftRequest = {
    prompt,
    fromAccount: asNonEmptyString(raw.fromAccount),
    threadId: asNonEmptyString(raw.threadId),
    recipientEmail: asNonEmptyString(raw.recipientEmail),
    recipientName: asNonEmptyString(raw.recipientName),
  };

  const dbPath = join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
  const db = openLeadsDb(dbPath);
  try {
    const result = await makeDraft(draftReq, { db });
    const draftId = randomUUID();
    // B-6: appendEvent must be best-effort. The draft has already been
    // generated (and Bedrock spend recorded); failing the request
    // because the audit JSONL is unwritable would surface as a
    // misleading "draft generation failed" 500 to the user.
    try {
      appendEvent({
        ts: Date.now(),
        kind: "email.draft_maker",
        what: `drafted email${draftReq.threadId ? ` for thread ${draftReq.threadId}` : ""}`,
        actor: "user",
        meta: {
          draftId,
          threadId: draftReq.threadId,
          recipientEmail: draftReq.recipientEmail,
          citationCount: result.citations.length,
          hasHyper: result.citations.some((c) => c.source === "hyper"),
          hasCalendar: result.citations.some((c) => c.source === "calendar"),
        },
      });
    } catch (err) {
      console.warn(
        "[email/draft-maker] audit append failed:",
        (err as Error).message,
      );
    }
    return NextResponse.json({ ...result, draftId });
  } catch (err) {
    if (err instanceof DailyCapExceededError) {
      return NextResponse.json(
        { error: "daily AI draft cap reached" },
        { status: 429 },
      );
    }
    if (err instanceof DraftAlreadyHandledError) {
      return NextResponse.json(
        { error: "thread already has a later outbound reply" },
        { status: 409 },
      );
    }
    console.warn(
      "[email/draft-maker] generation failed:",
      (err as Error).message,
    );
    return NextResponse.json(
      { error: "draft generation failed" },
      { status: 500 },
    );
  } finally {
    db.close();
  }
});
