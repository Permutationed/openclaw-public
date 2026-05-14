import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import { withRouteAuth } from "@/lib/route-auth";
import { readState } from "@/lib/reconciliation/state";
import { readSettings } from "@/lib/reconciliation/settings";
import { granolaProbe } from "@/lib/reconciliation/probes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRouteAuth(async () => {
  const [state, settings] = await Promise.all([readState(), readSettings()]);

  let granolaOk = false;
  let lastError: string | null = state.lastError ?? null;
  try {
    granolaOk = await granolaProbe();
  } catch (err) {
    granolaOk = false;
    lastError = (err as Error).message;
  }

  const nextCycleAt =
    state.lastCycleAt
      ? new Date(Date.parse(state.lastCycleAt) + settings.cycleIntervalMinutes * 60 * 1000).toISOString()
      : null;

  return NextResponse.json({
    running: state.enabled && !state.lastError,
    lastCycleAt: state.lastCycleAt,
    nextCycleAt,
    cyclesToday: state.cyclesToday,
    autoCorrectsToday: state.autoCorrectsToday,
    hyperQuestionsAnsweredToday: state.hyperQuestionsAnsweredToday,
    qwen: { ok: true, model: env.LAMBDA_MODEL },
    granola: { ok: granolaOk, lastSyncAt: state.lastCycleAt },
    outlook: { ok: true, accounts: 0 },
    lastError,
  });
});
