import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import { ensureBooted } from "@/server/boot";
import { appendEvent } from "@/server/audit";
import {
  findFreeSlots,
  CalendarNotConnectedError,
} from "@/lib/email/calendar";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Maximum window we'll search in one shot — guards against accidentally pulling years of busy intervals. */
const MAX_WINDOW_DAYS = 90;
const MAX_WINDOW_MS = MAX_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/** Hard ceiling on slot length (all-day calendars at 1d). */
const MAX_DURATION_MIN = 24 * 60;

function badRequest(error: string): Response {
  return NextResponse.json({ error }, { status: 400 });
}

export const GET = withRouteAuth(async (req) => {
  await ensureBooted();

  const url = new URL(req.url);
  const durationRaw = url.searchParams.get("durationMin");
  const startRaw = url.searchParams.get("windowStart");
  const endRaw = url.searchParams.get("windowEnd");
  const tz = url.searchParams.get("tz");

  if (!durationRaw || !startRaw || !endRaw || !tz) {
    return badRequest(
      "missing query params: durationMin, windowStart, windowEnd, tz are required",
    );
  }

  const durationMin = Number(durationRaw);
  if (!Number.isFinite(durationMin) || durationMin <= 0 || durationMin > MAX_DURATION_MIN) {
    return badRequest(
      `durationMin must be a positive number <= ${MAX_DURATION_MIN}`,
    );
  }

  const startMs = Date.parse(startRaw);
  const endMs = Date.parse(endRaw);
  if (!Number.isFinite(startMs)) return badRequest("windowStart must be an ISO timestamp");
  if (!Number.isFinite(endMs)) return badRequest("windowEnd must be an ISO timestamp");
  if (endMs <= startMs) return badRequest("windowEnd must be after windowStart");
  if (endMs - startMs > MAX_WINDOW_MS) {
    return badRequest(`window is too long (max ${MAX_WINDOW_DAYS} days)`);
  }

  try {
    const slots = await findFreeSlots({
      durationMin,
      window: { startISO: startRaw, endISO: endRaw },
      tz,
    });
    // B-6: best-effort audit — the freeBusy query already succeeded;
    // a failed JSONL append must not surface as a "calendar slot
    // lookup failed" 500.
    try {
      appendEvent({
        ts: Date.now(),
        kind: "email.calendar_slots",
        what: `queried ${slots.length} free slot(s) in ${tz}`,
        actor: "user",
        meta: {
          durationMin,
          windowStart: startRaw,
          windowEnd: endRaw,
          tz,
          slotCount: slots.length,
        },
      });
    } catch (err) {
      console.warn(
        "[email/calendar-slots] audit append failed:",
        (err as Error).message,
      );
    }
    return NextResponse.json({ slots });
  } catch (err) {
    if (err instanceof CalendarNotConnectedError) {
      return NextResponse.json(
        {
          error: "calendar not connected",
          action: "run-oauth",
          hint: "Run `bun scripts/google-oauth.ts` to connect Google Calendar.",
        },
        { status: 503 },
      );
    }
    // Don't echo upstream error text — it may include token/credential context.
    console.warn(
      "[email/calendar-slots] freeBusy query failed:",
      (err as Error).message,
    );
    return NextResponse.json(
      { error: "calendar slot lookup failed" },
      { status: 500 },
    );
  }
});
