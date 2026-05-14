import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { deleteLinkedInPost } from "@/lib/linkedin-bot/post-delete";
import { appendEvent } from "@/server/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Body {
  postUrl?: unknown;
  postId?: unknown;
}

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();

  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const postUrl = typeof body.postUrl === "string" ? body.postUrl : undefined;
  const postId = typeof body.postId === "string" ? body.postId : undefined;
  if (!postUrl && !postId) {
    return NextResponse.json(
      { ok: false, error: "postUrl or postId required" },
      { status: 400 },
    );
  }

  const result = await deleteLinkedInPost({ postUrl, postId });
  // BUG_AUDIT #013: best-effort audit — delete already happened.
  try {
    appendEvent({
      ts: Date.now(),
      kind: "li.post_delete",
      what: result.ok
        ? `linkedin post deleted ${postId ?? postUrl ?? ""}`.trim()
        : `linkedin post delete failed: ${result.error ?? "?"}`,
      actor: "user",
      meta: { postId, postUrl, ok: result.ok, error: result.error },
    });
  } catch (auditErr) {
    console.warn(
      "[linkedin/post-delete] audit append failed:",
      (auditErr as Error).message,
    );
  }
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error ?? "delete failed" },
      { status: 502 },
    );
  }
  return NextResponse.json({ ok: true });
});
