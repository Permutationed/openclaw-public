import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import {
  loadMode,
  setMode,
  setActiveSender,
  isPaused,
  setPaused,
  type GateMode,
  type Pipeline,
  type XSender,
} from "@/lib/x/mode";
import { withRouteAuth, requireRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID_PIPELINES: ReadonlySet<string> = new Set(["posts", "replies"]);
const VALID_MODES: ReadonlySet<string> = new Set(["draft_only", "approval", "auto_post"]);
const VALID_SENDERS: ReadonlySet<string> = new Set(["postiz", "browser"]);

export async function GET(req: Request) {
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const [mode, paused] = await Promise.all([loadMode(), isPaused()]);
  return NextResponse.json({ mode, paused });
}

interface PutBody {
  pipeline?: string;
  mode?: string;
  paused?: boolean;
  activeSender?: string;
}

export const PUT = withRouteAuth(async (req) => {
  await ensureBooted();
  const body = (await req.json().catch(() => ({}))) as PutBody;

  // Validate everything BEFORE committing any state, so a partially-bad
  // request doesn't leave half the change applied (e.g. pause flips while
  // mode validation rejects, leaving the caller with an error response and
  // a silently-changed pause flag).
  const wantPaused = typeof body.paused === "boolean";
  const wantMode = Boolean(body.pipeline || body.mode);
  const wantSender = typeof body.activeSender === "string";
  if (wantMode) {
    if (!body.pipeline || !VALID_PIPELINES.has(body.pipeline)) {
      return NextResponse.json(
        { error: "pipeline must be 'posts' or 'replies'" },
        { status: 400 },
      );
    }
    if (!body.mode || !VALID_MODES.has(body.mode)) {
      return NextResponse.json(
        { error: "mode must be 'draft_only', 'approval', or 'auto_post'" },
        { status: 400 },
      );
    }
  }
  if (wantSender) {
    if (!VALID_SENDERS.has(body.activeSender as string)) {
      return NextResponse.json(
        { error: "activeSender must be 'postiz' or 'browser'" },
        { status: 400 },
      );
    }
  }

  if (wantPaused) {
    await setPaused(body.paused as boolean);
  }
  if (wantMode) {
    await setMode(body.pipeline as Pipeline, body.mode as GateMode);
  }
  if (wantSender) {
    await setActiveSender(body.activeSender as XSender);
  }

  const [mode, paused] = await Promise.all([loadMode(), isPaused()]);
  return NextResponse.json({ ok: true, mode, paused });
});
