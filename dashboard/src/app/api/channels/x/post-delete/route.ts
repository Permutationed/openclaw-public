import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { deleteXTweet } from "@/lib/channels/x-browser-delete";
import { appendEvent } from "@/server/audit";
import { tweetIdFromUrl } from "@/lib/channels/x";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Body {
  tweetId?: unknown;
  tweetUrl?: unknown;
}

// BUG_AUDIT #011: numeric tweet IDs only — Twitter snowflake ids fit in
// 10-25 digits; the upper bound stops a 1MB junk string from reaching
// the browser delete helper.
const TWEET_ID_RE = /^\d{1,25}$/;

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();

  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const tweetIdRaw = typeof body.tweetId === "string" ? body.tweetId.trim() : "";
  const tweetUrlRaw = typeof body.tweetUrl === "string" ? body.tweetUrl.trim() : "";
  if (!tweetIdRaw && !tweetUrlRaw) {
    return NextResponse.json(
      { ok: false, error: "tweetId or tweetUrl required" },
      { status: 400 },
    );
  }

  // BUG_AUDIT #011: validate before any side effect. Prefer the URL when
  // both are supplied — derive the canonical numeric ID from it. Reject
  // any value that doesn't match the snowflake/URL shape.
  let tweetId: string | undefined;
  if (tweetUrlRaw) {
    const fromUrl = tweetIdFromUrl(tweetUrlRaw);
    if (!fromUrl) {
      return NextResponse.json(
        { ok: false, error: "tweetUrl must be a twitter.com/x.com /status/<id> URL" },
        { status: 400 },
      );
    }
    tweetId = fromUrl;
  } else if (TWEET_ID_RE.test(tweetIdRaw)) {
    tweetId = tweetIdRaw;
  } else {
    return NextResponse.json(
      { ok: false, error: "tweetId must be a numeric snowflake (1-25 digits)" },
      { status: 400 },
    );
  }
  const tweetUrl = tweetUrlRaw || undefined;

  const result = await deleteXTweet({ tweetId, tweetUrl });
  // BUG_AUDIT #013-style: audit failures must NOT mask the real
  // side-effect outcome. Wrap the audit append so a JSONL error logs
  // server-side but does not flip a successful delete into a 500.
  try {
    appendEvent({
      ts: Date.now(),
      kind: "x.browser_delete",
      what: result.ok
        ? `x tweet deleted ${tweetId ?? tweetUrl ?? ""}`.trim()
        : `x tweet delete failed: ${result.error ?? "?"}`,
      actor: "user",
      meta: { tweetId, tweetUrl, ok: result.ok, error: result.error },
    });
  } catch (auditErr) {
    console.warn(
      "[x/post-delete] audit append failed:",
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
