import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { postLinkedInUpdate, validatePostInput } from "@/lib/linkedin-bot/post";
import { appendEvent } from "@/server/audit";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// BUG_AUDIT #007: 16KB cap. LinkedIn posts are capped at 3000 chars
// by the platform; 16KB leaves headroom for a mediaUrls list. Stops
// arbitrary memory growth before Playwright is driven.
const MAX_POST_BODY = 16 * 1024;

interface Body {
  text?: unknown;
  mediaUrls?: unknown;
}

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();

  const parsed = await boundedJsonBody<Body>(req, MAX_POST_BODY);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  }
  const body = parsed.body;
  const text = typeof body.text === "string" ? body.text : "";
  const mediaUrls = Array.isArray(body.mediaUrls)
    ? (body.mediaUrls.filter((u) => typeof u === "string") as string[])
    : undefined;
  if (!text) {
    return NextResponse.json({ error: "text required" }, { status: 400 });
  }

  // Validate at the route boundary so client errors return 400 instead of
  // being mistaken for a Playwright send failure (502).
  const validation = validatePostInput({ text, mediaUrls });
  if (!validation.ok) {
    return NextResponse.json(
      { ok: false, error: validation.reason ?? "invalid input" },
      { status: 400 },
    );
  }

  const result = await postLinkedInUpdate({ text, mediaUrls });
  // BUG_AUDIT #013: audit append is best-effort — the post has
  // already been created on LinkedIn (or attempted) by this point;
  // a failed audit JSONL write must not surface as a 500 that the
  // operator would interpret as "post failed, retry".
  try {
    appendEvent({
      ts: Date.now(),
      kind: "li.post",
      what: result.ok
        ? `linkedin post created ${result.postId ?? ""}`.trim()
        : `linkedin post failed: ${result.error ?? "?"}`,
      actor: "user",
      meta: {
        textLength: text.length,
        ok: result.ok,
        error: result.error,
        postId: result.postId,
        postedUrl: result.postedUrl,
      },
    });
  } catch (auditErr) {
    console.warn(
      "[linkedin/post] audit append failed:",
      (auditErr as Error).message,
    );
  }

  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error ?? "post failed" },
      { status: 502 },
    );
  }
  return NextResponse.json({
    ok: true,
    postedUrl: result.postedUrl,
    postId: result.postId,
  });
});
