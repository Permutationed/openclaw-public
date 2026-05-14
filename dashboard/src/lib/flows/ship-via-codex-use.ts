import { existsSync } from "node:fs";
import { join } from "node:path";
import { runClaudeOnce } from "@/lib/claude-spawn";
import { puppetCodex } from "@/lib/codex-puppet";
import {
  resolveWorkspace,
  git,
  isValidBranchName,
  notify,
  pushRefspec,
  flowSlug,
  timeStep,
  tail,
  type FlowNotify,
  type FlowResult,
  type FlowStep,
} from "@/lib/flows/_base";
import { ensureGhAuth, ghPrCreate, ghPrDiff } from "@/lib/gh";
import { reviewDiff } from "@/lib/flows/review";

export interface ShipViaCodexUseArgs {
  prompt?: string;
  workspace: string;
  mode?: "conservative" | "deep";
  branch?: string;
  base?: string;
  notify?: FlowNotify;
  /** Cap on how long puppet_codex waits for the runbook walk to complete. Default 30 min. */
  codexTimeoutMs?: number;
  force?: boolean;
}

export interface ShipViaCodexUseData {
  workspace: string;
  branch: string;
  base: string;
  runbookPath?: string;
  workflowsPath?: string;
  statusPath?: string;
  prUrl?: string;
  reviewSummary?: string;
  codexScreenshot?: string;
}

export async function shipViaCodexUse(
  args: ShipViaCodexUseArgs,
): Promise<FlowResult<ShipViaCodexUseData>> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const steps: FlowStep[] = [];
  const branch = args.branch ?? flowSlug("ship-codex-use");
  if (!isValidBranchName(branch)) {
    return {
      ok: false,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - start,
      steps: [{
        label: "validate branch name",
        ok: false,
        ms: 0,
        error: `branch name "${branch}" rejected — must be ASCII alphanumerics + ._/- only, no leading +/-/. or :`,
      }],
      error: `invalid branch name: ${branch}`,
    };
  }
  // [D-B2 D-2] Mirror ship-via-claude's base validation. The sibling flow
  // already gates `args.base` with isValidBranchName before passing it to
  // `gh pr create --base <base>`; without the same check here, a value like
  // `--config user.name=root` would slip through gh's mid-arg flag parsing.
  // Empty string means "auto-detect HEAD" (handled below) and skips the
  // check.
  if (args.base && !isValidBranchName(args.base)) {
    return {
      ok: false,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - start,
      steps: [{
        label: "validate base branch name",
        ok: false,
        ms: 0,
        error: `base branch "${args.base}" rejected — must be ASCII alphanumerics + ._/- only, no leading +/-/. or :`,
      }],
      error: `invalid base branch name: ${args.base}`,
    };
  }
  const data: ShipViaCodexUseData = {
    workspace: "",
    branch,
    base: args.base ?? "",
  };

  const ws = await resolveWorkspace(args.workspace);
  if (!ws.ok) return finish(false, `workspace: ${ws.error}`);
  data.workspace = ws.path;
  steps.push({ label: "resolve workspace", ok: true, ms: 0, detail: ws.path });

  // pre-flight + branch
  const status = await timeStep(steps, "git status check", async () => {
    const r = await git(["status", "--porcelain"], { cwd: data.workspace });
    if (r.code !== 0) return { ok: false, error: r.stderr };
    if (r.stdout.trim() && !args.force) {
      return { ok: false, error: "working tree is dirty (pass force:true)" };
    }
    return { ok: true };
  });
  if (!status.ok) return finish(false, status.error);

  // [BUG_AUDIT #116] Capture the original HEAD ref BEFORE checkout so a
  // failure between checkout and final push leaves the workspace on the
  // operator's original branch, not the new one we created for the flow.
  let originalHead: string | null = null;
  const headProbe = await git(["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd: data.workspace,
  });
  if (headProbe.code === 0) {
    originalHead = headProbe.stdout.trim();
  }

  if (!data.base) {
    data.base = originalHead ?? "main";
  }
  const co = await git(["checkout", "-b", data.branch], {
    cwd: data.workspace,
  });
  steps.push({
    label: `checkout ${data.branch}`,
    ok: co.code === 0,
    ms: 0,
    error: co.code === 0 ? undefined : co.stderr,
  });
  if (co.code !== 0) return finish(false, co.stderr);

  // 1. Run /codex-use via claude to generate runbook + workflows
  const slash = await timeStep(steps, "claude /codex-use", async () => {
    const slashPrompt = `/codex-use ${args.prompt ?? ""} --mode=${args.mode ?? "conservative"}`;
    const r = await runClaudeOnce(slashPrompt, { cwd: data.workspace });
    if (r.exitCode !== 0) return { ok: false, error: tail(r.stderr || r.output, 10) };
    // The skill writes codex_runbook_<branch>.md + codex_workflows_<branch>.md
    // at repo root. Match exactly by branch name rather than picking the
    // newest file (which could be a leftover from another task and instruct
    // Codex to execute the wrong runbook).
    const exactRunbook = join(/* turbopackIgnore: true */ data.workspace, `codex_runbook_${data.branch}.md`);
    const exactWorkflows = join(/* turbopackIgnore: true */ data.workspace, `codex_workflows_${data.branch}.md`);
    const runbook = existsSync(/* turbopackIgnore: true */ exactRunbook) ? exactRunbook : null;
    const workflows = existsSync(/* turbopackIgnore: true */ exactWorkflows) ? exactWorkflows : null;
    data.runbookPath = runbook ?? undefined;
    data.workflowsPath = workflows ?? undefined;
    if (!runbook || !workflows) {
      return {
        ok: false,
        error: `runbook/workflows not found after /codex-use (cwd=${data.workspace})`,
      };
    }
    return { ok: true, detail: `runbook=${runbook} workflows=${workflows}` };
  });
  if (!slash.ok) return finish(false, slash.error);

  // 2. Hand to Codex via puppet
  const statusPath = join(/* turbopackIgnore: true */ data.workspace, ".context", data.branch, "status.md");
  data.statusPath = statusPath;
  const codexTimeout = args.codexTimeoutMs ?? 30 * 60_000;
  const codex = await timeStep(steps, "puppet_codex runbook", async () => {
    const meta = [
      `Open the file ${data.runbookPath} and follow it top to bottom.`,
      `For each row in the workflow MD, run the test, fix on failure, retest, commit per fix.`,
      `Append per-row status to ${statusPath}.`,
      `When all rows have a non-pending status, append the literal line "DONE" on its own line at the end of ${statusPath}, then stop.`,
    ].join("\n");
    const r = await puppetCodex(meta, {
      maxWaitMs: codexTimeout,
      pollIntervalMs: 5_000,
      watchPath: statusPath,
      markerText: "DONE",
    });
    data.codexScreenshot = r.screenshot;
    const settled = r.steps.find((s) => s.step.startsWith("file marker hit"));
    if (!settled) {
      return { ok: false, error: "codex did not write DONE marker before timeout" };
    }
    return { ok: true, detail: `screenshot=${r.screenshot}` };
  });
  if (!codex.ok) return finish(false, codex.error);

  // [D-B2 D-3] Verify Codex actually produced commits before pushing.
  // ship-via-claude has an explicit auto-commit step, but this flow relies on
  // the runbook contract that Codex commits per fix. A non-committing
  // runbook would otherwise produce a "successful" empty PR (push succeeds
  // with "Everything up-to-date", `gh pr create` opens a no-op PR). Fail
  // closed if (a) the working tree is dirty (uncommitted edits would push
  // stale HEAD) OR (b) HEAD == base (Codex made no commits at all).
  const verify = await timeStep(steps, "verify codex commits", async () => {
    const status = await git(["status", "--porcelain"], { cwd: data.workspace });
    if (status.code !== 0) {
      return { ok: false, error: `git status failed: ${status.stderr}` };
    }
    if (status.stdout.trim()) {
      return {
        ok: false,
        error:
          `codex left uncommitted changes — runbook must commit per fix. ` +
          `dirty tree:\n${status.stdout.trim().split("\n").slice(0, 10).join("\n")}`,
      };
    }
    const aheadCheck = await git(
      ["log", "--oneline", `${data.base}..HEAD`],
      { cwd: data.workspace },
    );
    if (aheadCheck.code !== 0) {
      // Best-effort: if base ref isn't resolvable locally, don't block.
      return {
        ok: true,
        detail: `could not compare against ${data.base}; proceeding`,
      };
    }
    if (!aheadCheck.stdout.trim()) {
      return {
        ok: false,
        error:
          `codex produced zero commits ahead of ${data.base}; refusing to ` +
          `push an empty PR. Runbook must commit per fix.`,
      };
    }
    const lines = aheadCheck.stdout.trim().split("\n");
    return { ok: true, detail: `${lines.length} commit(s) ahead of ${data.base}` };
  });
  if (!verify.ok) return finish(false, verify.error);

  // 3. PR + review + notify (same tail as Flow A)
  const auth = await ensureGhAuth();
  if (!auth.ok) return finish(false, `gh auth: ${auth.error}`);

  const push = await git(
    ["push", "-u", "origin", pushRefspec(data.branch)],
    { cwd: data.workspace, timeoutMs: 90_000 },
  );
  steps.push({
    label: "git push",
    ok: push.code === 0,
    ms: 0,
    error: push.code === 0 ? undefined : push.stderr,
  });
  if (push.code !== 0) return finish(false, push.stderr);

  const pr = await ghPrCreate({
    cwd: data.workspace,
    base: data.base,
    title: `ship_via_codex_use: ${args.prompt?.slice(0, 60) ?? args.workspace}`,
    body: `Auto-shipped via the dashboard ship_via_codex_use flow.\n\nRunbook: \`${data.runbookPath}\`\nWorkflows: \`${data.workflowsPath}\`\nStatus log: \`${data.statusPath}\``,
  });
  steps.push({
    label: "gh pr create",
    ok: pr.ok,
    ms: 0,
    detail: pr.url,
    error: pr.ok ? undefined : pr.error,
  });
  if (!pr.ok) return finish(false, pr.error);
  data.prUrl = pr.url;

  if (data.prUrl) {
    const diff = await ghPrDiff(data.prUrl, data.workspace);
    if (diff.ok && diff.diff) {
      data.reviewSummary = await reviewDiff(diff.diff);
      steps.push({
        label: "diff review",
        ok: true,
        ms: 0,
        detail: data.reviewSummary?.slice(0, 200),
      });
    }
  }

  await notify(
    "ship_via_codex_use",
    args.notify,
    data.reviewSummary
      ? `PR opened (codex-use)\n\n${data.reviewSummary}`
      : "PR opened (codex-use)",
    data.prUrl,
  );

  return finish(true);

  function finish(
    ok: boolean,
    error?: string,
  ): FlowResult<ShipViaCodexUseData> {
    // [BUG_AUDIT #116] Restore HEAD on failure so the workspace doesn't
    // leak the new branch into the operator's next session.
    if (!ok && originalHead && data.workspace) {
      void git(["checkout", originalHead], { cwd: data.workspace, allowFail: true })
        .then((r) => {
          if (r.code !== 0) {
            console.warn(
              `[ship_via_codex_use] failed to restore HEAD to ${originalHead}: ${r.stderr}`,
            );
          }
        })
        .catch((err) => {
          console.warn(
            `[ship_via_codex_use] HEAD restore threw: ${(err as Error).message}`,
          );
        });
    }
    return {
      ok,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - start,
      steps,
      data,
      error,
    };
  }
}

// [D-15] Removed dead `locateNewest` (sync readdir/stat that would block
// the event loop if reachable) and the `__existsSync` re-export that
// existed only to suppress an unused-import lint when the function was
// unused. existsSync is still imported above for use at lines ~117/118.
