import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import {
  buildAcceptanceResponse,
  pollAcceptance,
  readAcceptanceState,
  sendAcceptanceDigest,
} from "@/lib/linkedin-bot/acceptance";
import { withRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRouteAuth(async (req) => {
  await ensureBooted();
  const state = await readAcceptanceState();
  const url = new URL(req.url);
  const includePerTarget = url.searchParams.get("include") === "perTarget";
  return NextResponse.json(buildAcceptanceResponse(state, { includePerTarget }));
});

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();

  let body: { action?: string } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    /* allow empty body */
  }
  const action = String(body.action ?? "poll");

  switch (action) {
    case "poll": {
      const result = await pollAcceptance();
      // BUG-A-1 (high): trust `result.ok` directly. The previous regex on
      // `result.note` only caught "scrape failed" / "error:" notes, but
      // pollAcceptance() also returns ok:false with notes like
      // "not logged in", "cooldown:<reason>", and "blank-scrape:..." —
      // those slipped through the regex and produced top-level ok:true
      // for genuine auth failures and blank-scrape refusals.
      const innerOk = result.ok === true;
      return NextResponse.json({ ok: innerOk, result }, { status: innerOk ? 200 : 502 });
    }
    case "digest": {
      const result = await sendAcceptanceDigest();
      // BUG-A-2 (high): sendAcceptanceDigest() returns
      // { delivered, count, note } — there is no `ok` field, so the old
      // `result.ok !== false` check was always true. Base success on
      // `result.delivered`, but distinguish the legitimate "nothing to
      // digest" case (count===0) from a true delivery failure: when the
      // queue is empty there's nothing to deliver, so report ok:true.
      const nothingToDigest = result.count === 0;
      const innerOk = result.delivered || nothingToDigest;
      return NextResponse.json({ ok: innerOk, result }, { status: innerOk ? 200 : 502 });
    }
    default:
      return NextResponse.json({ error: "action must be poll|digest" }, { status: 400 });
  }
});
