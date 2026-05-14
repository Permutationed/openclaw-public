import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import {
  evaluateCooldown,
  setCooldown,
  clearCooldown,
  VALID_REASONS,
  type CooldownReason,
} from "@/lib/linkedin-bot/cooldown";
import { withRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRouteAuth(async () => {
  await ensureBooted();
  const cd = await evaluateCooldown();
  return NextResponse.json(cd);
});

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();
  let body: {
    action?: string;
    reason?: string;
    durationMs?: number;
    detail?: string;
    until?: string;
  } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    /* allow empty */
  }
  const action = String(body.action ?? "");
  if (action === "clear") {
    return NextResponse.json(await clearCooldown());
  }
  if (action === "set") {
    const rawReason = body.reason ?? "manual";
    if (!VALID_REASONS.has(rawReason as CooldownReason)) {
      return NextResponse.json(
        {
          error: `invalid reason '${rawReason}'. Must be one of: ${[...VALID_REASONS].join(", ")}`,
        },
        { status: 400 },
      );
    }
    if (body.durationMs != null && !Number.isFinite(Number(body.durationMs))) {
      return NextResponse.json({ error: "durationMs must be a finite number" }, { status: 400 });
    }
    if (body.until != null) {
      const t = Date.parse(String(body.until));
      if (!Number.isFinite(t) || t <= Date.now()) {
        return NextResponse.json(
          { error: "until must be a parseable ISO timestamp in the future" },
          { status: 400 },
        );
      }
    }
    try {
      const cd = await setCooldown(rawReason as CooldownReason, {
        durationMs: body.durationMs != null ? Number(body.durationMs) : undefined,
        detail: body.detail,
        until: body.until,
      });
      return NextResponse.json(cd);
    } catch (err) {
      return NextResponse.json(
        { error: String((err as Error).message ?? err) },
        { status: 400 },
      );
    }
  }
  return NextResponse.json({ error: "action must be set|clear" }, { status: 400 });
});
