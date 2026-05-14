import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { invalidateGbrainStatsCache, spawnGbrain } from "@/lib/gbrain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// In-flight guard at the route layer. The gbrain CLI internally serializes
// via `withGbrainLock`, but each pending request still holds its 60s
// response stream — so multi-click of the UI button or a runaway cron
// can serialize many minutes of "do this work" against the gbrain queue.
// Reject duplicates with 429 instead of queuing them.
let inFlight: Promise<unknown> | null = null;

export const POST = withRouteAuth(async () => {
  if (inFlight) {
    return NextResponse.json(
      { error: "sweep-stale already in flight" },
      { status: 429 },
    );
  }
  await ensureBooted();
  const work = (async () => {
    const r = await spawnGbrain(["embed", "--stale"], { timeoutMs: 60_000 });
    invalidateGbrainStatsCache();
    return r;
  })();
  inFlight = work.catch(() => undefined);
  try {
    const r = await work;
    if (r.code !== 0) {
      return NextResponse.json(
        { error: r.stderr || `gbrain exited ${r.code}` },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, stdout: r.stdout });
  } finally {
    inFlight = null;
  }
});
