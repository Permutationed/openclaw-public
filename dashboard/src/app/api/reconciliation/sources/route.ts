import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import {
  claudeBinProbe,
  granolaTranscriptsCountLast24h,
  leadsLast24hCount,
} from "@/lib/reconciliation/probes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRouteAuth(async () => {
  const [granolaResult, emailResult, hyperResult] = await Promise.allSettled([
    (async () => {
      const count = await granolaTranscriptsCountLast24h();
      return { count };
    })(),
    (async () => {
      const count = await leadsLast24hCount();
      return { count };
    })(),
    (async () => {
      const ok = await claudeBinProbe();
      return { ok };
    })(),
  ]);

  const granola =
    granolaResult.status === "fulfilled"
      ? { ok: true, transcriptsLast24h: granolaResult.value.count }
      : { ok: false, transcriptsLast24h: 0, error: (granolaResult.reason as Error).message };

  const email =
    emailResult.status === "fulfilled"
      ? { ok: true, leadsLast24h: emailResult.value.count }
      : { ok: false, leadsLast24h: 0, error: (emailResult.reason as Error).message };

  const hyper =
    hyperResult.status === "fulfilled"
      ? { ok: hyperResult.value.ok, ...(hyperResult.value.ok ? {} : { error: "claude binary not executable" }) }
      : { ok: false, error: (hyperResult.reason as Error).message };

  return NextResponse.json({ granola, email, hyper });
});
