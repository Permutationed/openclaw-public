import { getAudit } from "@/lib/audit-log";
import { runClaudeOnce } from "@/lib/claude-spawn";
import {
  notify,
  resolveWorkspace,
  type FlowNotify,
  type FlowResult,
  type FlowStep,
} from "@/lib/flows/_base";

export interface SweepToolFailuresArgs {
  hours?: number;
  workspace?: string;
  notify?: FlowNotify;
  minClusterSize?: number;
  /** If true, kick rescue runs for clusters above threshold. Default false. */
  autoRescue?: boolean;
}

export interface SweepToolFailuresData {
  totalFailures: number;
  clusters: Array<{ tool: string; count: number; sample: string }>;
  rescued: number;
}

export async function sweepToolFailures(
  args: SweepToolFailuresArgs,
): Promise<FlowResult<SweepToolFailuresData>> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const steps: FlowStep[] = [];
  const hours = args.hours ?? 6;
  const minCluster = args.minClusterSize ?? 3;

  const audit = getAudit();
  const since = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  // Use FTS to find tool_result events containing "ok\":false".
  const failures = audit.search(`ok":false`, 200);
  const recent = failures.filter(
    (e) => e.actionType === "tool_result" && e.timestamp >= since,
  );
  steps.push({
    label: "audit failure scan",
    ok: true,
    ms: 0,
    detail: `${recent.length} failures in ${hours}h`,
  });

  const buckets = new Map<string, { count: number; sample: string }>();
  for (const ev of recent) {
    let toolName = "(unknown)";
    try {
      const raw = ev.raw as { tool_name?: string; name?: string };
      toolName = raw?.tool_name ?? raw?.name ?? toolName;
    } catch {
      /* skip */
    }
    const key = toolName;
    const b = buckets.get(key) ?? { count: 0, sample: ev.text };
    b.count += 1;
    if (b.sample.length > ev.text.length) b.sample = ev.text;
    buckets.set(key, b);
  }
  const clusters: SweepToolFailuresData["clusters"] = Array.from(
    buckets.entries(),
  )
    .filter(([, v]) => v.count >= minCluster)
    .map(([tool, v]) => ({ tool, count: v.count, sample: v.sample.slice(0, 240) }))
    .sort((a, b) => b.count - a.count);

  const data: SweepToolFailuresData = {
    totalFailures: recent.length,
    clusters,
    rescued: 0,
  };

  if (args.autoRescue && clusters.length > 0) {
    const ws = await resolveWorkspace(args.workspace);
    if (!ws.ok) {
      // Fail closed: don't fall back to process.cwd() — that's the
      // dashboard's own working directory and Claude would commit fixes
      // into the wrong repository. Surface the resolution
      // failure as a step error and skip the rescue loop entirely.
      steps.push({
        label: "resolve workspace for autoRescue",
        ok: false,
        ms: 0,
        error: ws.error + (ws.candidates?.length ? ` (candidates: ${ws.candidates.join(", ")})` : ""),
      });
      const finishedAt = new Date().toISOString();
      return {
        ok: false,
        startedAt,
        finishedAt,
        durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
        steps,
        data,
        error: `autoRescue requested but workspace did not resolve: ${ws.error}`,
      };
    }
    const wsPath = ws.path;
    for (const c of clusters.slice(0, 3)) {
      const prompt = [
        `Tool '${c.tool}' has failed ${c.count} times in the last ${hours}h.`,
        `Sample failure result:`,
        c.sample,
        "",
        "Investigate the root cause in the tool's source. Apply a fix and add a regression test if reasonable.",
        "Commit the change. Do not push.",
      ].join("\n");
      const r = await runClaudeOnce(prompt, { cwd: wsPath });
      if (r.exitCode === 0) data.rescued += 1;
      steps.push({
        label: `rescue ${c.tool}`,
        ok: r.exitCode === 0,
        ms: r.durationMs,
        error: r.exitCode === 0 ? undefined : r.stderr.slice(0, 200),
      });
    }
  }

  const summaryLines = [
    `Failures (${hours}h): ${recent.length}`,
    ...clusters.slice(0, 5).map((c) => `  ${c.tool}: ${c.count}`),
    args.autoRescue ? `Rescues: ${data.rescued}` : "Rescues: skipped",
  ];
  await notify("sweep_tool_failures", args.notify, summaryLines.join("\n"));

  return {
    ok: true,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - start,
    steps,
    data,
  };
}
