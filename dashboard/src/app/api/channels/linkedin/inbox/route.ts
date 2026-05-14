import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { sweepInbox, readInbox } from "@/lib/linkedin-bot/inbox";
import { evaluateCooldown } from "@/lib/linkedin-bot/cooldown";
import { refreshLoginStatus } from "@/lib/linkedin-bot/login";
import { requireRouteAuth, withRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  // LinkedIn inbox previously readable without auth.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  try {
    const { threads, malformed } = await readInbox();
    return NextResponse.json({ count: threads.length, threads, malformed });
  } catch (err) {
    return NextResponse.json(
      { error: String((err as Error)?.message ?? err) },
      { status: 500 },
    );
  }
}

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();
  let body: { action?: string; force?: boolean } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    /* allow empty */
  }
  if (body.action !== "sweep") {
    return NextResponse.json({ error: "action must be 'sweep'" }, { status: 400 });
  }

  if (!body.force) {
    const cd = await evaluateCooldown();
    if (cd.active) {
      return NextResponse.json(
        { ok: false, error: `cooldown active (${cd.reason})`, cooldown: cd },
        { status: 409 },
      );
    }
    const login = await refreshLoginStatus();
    if (!login.loggedIn) {
      return NextResponse.json(
        { ok: false, error: "not logged in" },
        { status: 401 },
      );
    }
  }
  try {
    const result = await sweepInbox();
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: String((err as Error)?.message ?? err) },
      { status: 500 },
    );
  }
});
