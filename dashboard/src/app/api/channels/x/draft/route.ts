import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { loadMode } from "@/lib/x/mode";
import { tweetIdFromUrl } from "@/lib/channels/x";
import { withQueueLock } from "@/lib/pacer/queue";
import type { XQueueItem } from "@/lib/x/gate";
import { filterOne } from "@/lib/x-likes/filters";
import { codepointLength } from "@/lib/x/rules";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  text?: unknown;
  kind?: unknown;
  replyToUrl?: unknown;
};

function channelDir(): string {
  return join(env.HOME, ".openclaw", "dashboard", "channels", "x");
}

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();

  const body = (await req.json().catch(() => ({}))) as Body;
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) {
    return NextResponse.json({ error: "text required" }, { status: 400 });
  }
  if (codepointLength(text) > 280) {
    return NextResponse.json({ error: "text must be 280 characters or fewer" }, { status: 400 });
  }
  const replyToUrl = typeof body.replyToUrl === "string" ? body.replyToUrl.trim() : "";
  const kind: XQueueItem["kind"] = body.kind === "reply" || replyToUrl ? "reply" : "post";

  // Apply the same content filters VOICE drafts go through — reject
  // @-mentions, URLs, bare domains, and hashtags so a draft created via
  // this route can't slip past the gate's rules and auto-post unsafe
  // content. Use minLength: 1 because the route already enforces non-empty
  // and we don't want to reject legitimate short replies. [C-59]
  const filtered = filterOne(text, { minLength: 1 });
  if (!filtered.ok) {
    return NextResponse.json(
      { error: `draft rejected: ${filtered.reason}` },
      { status: 400 },
    );
  }

  // Reject reply drafts whose URL doesn't parse to a tweet ID rather than
  // letting them be enqueued and then either silently posted as top-level
  // or rejected later by the gate. Failing at draft time gives
  // the user immediate feedback.
  if (kind === "reply") {
    if (!replyToUrl) {
      return NextResponse.json({ error: "replyToUrl required for reply" }, { status: 400 });
    }
    if (!tweetIdFromUrl(replyToUrl)) {
      return NextResponse.json(
        { error: `replyToUrl must contain a valid /status/<id> segment (got: ${replyToUrl})` },
        { status: 400 },
      );
    }
  }

  const mode = await loadMode();
  const item: XQueueItem = {
    id: randomUUID(),
    recipient: replyToUrl,
    body: text,
    vendor: mode.activeSender,
    kind,
    replyToUrl: replyToUrl || undefined,
    status: "queued",
    createdAt: new Date().toISOString(),
  };

  const dir = channelDir();
  await fs.mkdir(dir, { recursive: true });
  // Acquire the same per-file mutex the gate / pacer / queue PATCH route
  // use. Previously this route used a different lock key ("x-queue") which
  // didn't serialize against the queue rewriters, so a concurrent rewrite
  // could clobber the appended draft.
  await withQueueLock("x", async () => {
    await fs.appendFile(join(dir, "queue.jsonl"), JSON.stringify(item) + "\n", "utf8");
  });

  return NextResponse.json({ ok: true, item, outcome: "draft_kept" });
});
