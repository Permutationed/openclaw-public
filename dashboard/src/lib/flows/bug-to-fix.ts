import { spawnGbrain, parseSearchHits } from "@/lib/gbrain";
import { shipViaClaude } from "@/lib/flows/ship-via-claude";
import {
  notify,
  type FlowNotify,
  type FlowResult,
  type FlowStep,
} from "@/lib/flows/_base";

export interface BugToFixArgs {
  bugText: string;
  workspace?: string;
  duplicateThreshold?: number;
  notify?: FlowNotify;
}

export interface BugToFixData {
  duplicate: boolean;
  topMatch?: { slug: string; score: number; snippet: string };
  shipResult?: unknown;
  /**
   * Discriminator so callers can distinguish a real fix attempt from a
   * punt. "duplicate" — found a near-match in gbrain. "punt-no-workspace"
   * — captured the bug but had no workspace to ship into. "shipped" — a
   * fix run was attempted (success/failure reflected in `ship.ok`).
   */
  outcome: "duplicate" | "punt-no-workspace" | "shipped";
}

export async function bugToFix(
  args: BugToFixArgs,
): Promise<FlowResult<BugToFixData>> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const steps: FlowStep[] = [];
  const data: BugToFixData = { duplicate: false, outcome: "shipped" };

  // 1. Lookup similar past bugs in gbrain
  const r = await spawnGbrain(["query", args.bugText, "--limit", "3"], {
    timeoutMs: 6_000,
  });
  if (r.code !== 0) {
    steps.push({
      label: "gbrain query",
      ok: false,
      ms: 0,
      error: r.stderr.slice(0, 200),
    });
  }
  const hits = parseSearchHits(r.stdout);
  steps.push({
    label: "gbrain query",
    ok: true,
    ms: 0,
    detail: `${hits.length} hits`,
  });

  const threshold = args.duplicateThreshold ?? 0.6;
  if (hits[0] && hits[0].score >= threshold) {
    data.duplicate = true;
    data.outcome = "duplicate";
    data.topMatch = {
      slug: hits[0].slug,
      score: hits[0].score,
      snippet: hits[0].snippet.slice(0, 240),
    };
    await notify(
      "bug_to_fix",
      args.notify,
      `Duplicate bug detected (score ${hits[0].score.toFixed(2)}). See ${hits[0].slug}.\n${hits[0].snippet.slice(0, 200)}`,
    );
    return finish(true);
  }

  if (!args.workspace) {
    data.outcome = "punt-no-workspace";
    await notify(
      "bug_to_fix",
      args.notify,
      `Novel bug captured but no workspace provided — manual triage required.\n\n${args.bugText.slice(0, 500)}`,
    );
    // ok:false so callers can distinguish punt-no-workspace from a real ship failure (via `outcome`).
    return finish(false);
  }

  const ship = await shipViaClaude({
    prompt: `Bug report (autoreceived):\n\n${args.bugText}\n\nDiagnose root cause and fix. Add a regression test where reasonable.`,
    workspace: args.workspace,
    notify: args.notify,
  });
  data.shipResult = ship;
  data.outcome = "shipped";
  steps.push({
    label: "ship_via_claude_code",
    ok: ship.ok,
    ms: ship.durationMs,
    detail: ship.data?.prUrl,
    error: ship.error,
  });

  return finish(ship.ok);

  function finish(ok: boolean): FlowResult<BugToFixData> {
    return {
      ok,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - start,
      steps,
      data,
    };
  }
}
