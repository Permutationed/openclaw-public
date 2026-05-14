import type { FlowResult } from "@/lib/flows/_base";
import { nowIso, notify } from "@/lib/flows/_base";
import {
  runWithdrawSweep,
  type SweepResult,
} from "@/lib/linkedin-bot/withdraw";

export interface LinkedInAutoWithdrawArgs {
  notify?: { channel: "telegram" | "email" | "x" | "linkedin"; recipient: string };
}

export async function linkedinAutoWithdrawFlow(
  args: Record<string, unknown>,
): Promise<FlowResult<SweepResult>> {
  const startedAt = nowIso();
  const start = Date.now();
  let sweep: SweepResult;
  try {
    sweep = await runWithdrawSweep();
  } catch (err) {
    const finishedAt = nowIso();
    return {
      ok: false,
      startedAt,
      finishedAt,
      durationMs: Date.now() - start,
      steps: [
        {
          label: "linkedin_auto_withdraw",
          ok: false,
          ms: Date.now() - start,
          error: (err as Error).message,
        },
      ],
      error: (err as Error).message,
    };
  }
  const finishedAt = nowIso();
  const ms = Date.now() - start;

  // BUG-A-50 (low): the previous summary collapsed three meaningfully
  // different outcomes (cooldown-blocked, all-errors, normal-with-some-
  // errors) into the same flow.ok=false signal, so downstream notify
  // wrappers labeled them all generic "flow failed". Differentiate so the
  // operator sees what actually happened.
  let outcomeLabel: string;
  let flowOk: boolean;
  if (!sweep.enabled) {
    outcomeLabel = "disabled";
    flowOk = true; // disabled is fine — not a flow failure
  } else if (sweep.cooldownBlocked) {
    outcomeLabel = `cooldown-blocked: ${sweep.note}`;
    flowOk = true; // cooldown-blocked is expected, not a flow failure
  } else if (sweep.errors > 0 && sweep.errors === sweep.attempted) {
    outcomeLabel = `all-errors: ${sweep.note}`;
    flowOk = false;
  } else if (sweep.errors > 0) {
    outcomeLabel = `partial: ${sweep.note}`;
    flowOk = true; // some progress was made
  } else {
    outcomeLabel = sweep.note;
    flowOk = true;
  }
  const summary = `LinkedIn auto-withdraw · ${outcomeLabel}`;

  // Only notify when there's signal worth surfacing — a no-op cycle on a
  // disabled rule would spam the operator otherwise. Cooldown-blocked
  // cycles ARE worth surfacing once per cycle so the operator knows.
  const shouldNotify =
    sweep.enabled &&
    (sweep.attempted > 0 || sweep.cooldownBlocked === true);
  if (shouldNotify) {
    const notifyArg = args.notify as
      | LinkedInAutoWithdrawArgs["notify"]
      | undefined;
    await notify("linkedin_auto_withdraw", notifyArg, summary);
  }

  return {
    ok: flowOk,
    startedAt,
    finishedAt,
    durationMs: ms,
    steps: [
      {
        label: "sweep",
        ok: sweep.ok,
        ms,
        detail: summary,
      },
    ],
    data: sweep,
  };
}
