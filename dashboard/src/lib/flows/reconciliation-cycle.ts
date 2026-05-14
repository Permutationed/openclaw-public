import type { FlowResult } from "@/lib/flows/_base";
import { runCycle } from "@/lib/reconciliation/daemon";

export async function reconciliationCycleFlow(): Promise<FlowResult> {
  const result = await runCycle();
  return {
    ok: result.ok,
    startedAt: result.startedAt,
    finishedAt: result.finishedAt,
    durationMs: result.durationMs,
    steps: [
      {
        label: result.skipped ? `skipped:${result.reason ?? "unknown"}` : "cycle",
        ok: result.ok,
        ms: result.durationMs,
        detail: `proposalsApplied=${result.proposalsApplied} questionsAnswered=${result.questionsAnswered}`,
        error: result.error,
      },
    ],
    data: result,
    error: result.error,
  };
}
