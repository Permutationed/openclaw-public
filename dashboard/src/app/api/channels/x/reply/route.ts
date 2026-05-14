import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { fetchTweetContext } from "@/lib/x/oembed";
import { generateX } from "@/lib/x/generate";
import { enqueueAndRoute } from "@/lib/x/gate";
import { tweetIdFromUrl } from "@/lib/channels/x";
import { withRouteAuth } from "@/lib/route-auth";
import { loadRules, validate } from "@/lib/x/rules";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface ReplyRequest {
  url?: string;
  text?: string;
  contextOverride?: string;
  authorOverride?: string;
}

const ALLOWED_HOSTS = new Set([
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
  "x.com",
  "www.x.com",
  "mobile.x.com",
]);

function validateXUrl(raw: string): { ok: boolean; reason?: string; tweetId?: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: "url is not parseable" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "url protocol must be http(s)" };
  }
  if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: false, reason: `url host must be twitter.com or x.com (got ${parsed.hostname})` };
  }
  const tweetId = tweetIdFromUrl(raw);
  if (!tweetId) {
    return { ok: false, reason: "url does not contain a valid /status/<id> segment" };
  }
  return { ok: true, tweetId };
}

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();
  const body = (await req.json().catch(() => ({}))) as ReplyRequest;
  const url = body.url?.trim();
  if (!url) {
    return NextResponse.json({ error: "url required" }, { status: 400 });
  }
  const validation = validateXUrl(url);
  if (!validation.ok) {
    return NextResponse.json({ error: validation.reason }, { status: 400 });
  }

  const exactText = body.text?.trim();
  let tweetText = body.contextOverride;
  let authorHandle = body.authorOverride;
  if (!tweetText && !exactText) {
    const ctx = await fetchTweetContext(url);
    if (!ctx) {
      return NextResponse.json(
        { error: "could not fetch tweet via oembed (URL may be private, deleted, or rate-limited)" },
        { status: 502 },
      );
    }
    tweetText = ctx.text;
    authorHandle = authorHandle ?? ctx.authorHandle;
  }

  // Run X rules on exact-text replies too. Previously the route returned a
  // fabricated `validation: { valid: true }` for exact text, so overlength
  // or rule-violating replies could be queued (especially in draft_only
  // mode where the gate's own validate() never runs).
  let gen;
  if (exactText) {
    const rules = await loadRules();
    const v = validate(exactText, rules);
    if (!v.valid) {
      return NextResponse.json(
        {
          error: `text rejected by X rules: ${v.issues.join("; ")}`,
          validation: v,
        },
        { status: 400 },
      );
    }
    gen = { text: exactText, validation: v, examplesUsed: 0 };
  } else {
    gen = await generateX({
      kind: "reply",
      context: tweetText ?? "",
      contextAuthor: authorHandle,
    });
  }

  const outcome = await enqueueAndRoute({
    body: gen.text,
    kind: "reply",
    replyToUrl: url,
  });

  try {
    const { appendEvent } = await import("@/server/audit");
    appendEvent({
      ts: Date.now(),
      kind: "x.reply",
      what: `X reply drafted → ${url}`,
      actor: "user",
      meta: {
        replyToUrl: url,
        authorHandle,
        outcome: outcome.outcome,
        modeUsed: outcome.modeUsed,
        textLength: gen.text.length,
      },
    });
  } catch {
    /* audit must not break reply */
  }

  return NextResponse.json({
    ok: true,
    sourceTweet: { text: tweetText ?? "", authorHandle },
    draft: gen.text,
    validation: gen.validation,
    examplesUsed: gen.examplesUsed,
    outcome: outcome.outcome,
    modeUsed: outcome.modeUsed,
    item: outcome.item,
  });
});
