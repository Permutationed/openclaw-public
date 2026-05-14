import { runClaudeOnce } from "@/lib/claude-spawn";
import { gh, ensureGhAuth, ghPrComment } from "@/lib/gh";
import {
  notify,
  resolveWorkspace,
  git,
  timeStep,
  type FlowNotify,
  type FlowResult,
  type FlowStep,
} from "@/lib/flows/_base";

export interface TriagePrCommentsArgs {
  workspace?: string;
  reviewer?: string;
  notify?: FlowNotify;
  /** Skip rescue runs and only report comments. Default false. */
  reportOnly?: boolean;
}

export interface TriagePrCommentsData {
  prsScanned: number;
  commentsFound: number;
  rescuesKicked: number;
  prUrls: string[];
}

interface PrSummary {
  number: number;
  url: string;
  title: string;
  headRefName: string;
}

interface PrComment {
  body: string;
  path?: string | null;
  line?: number | null;
}

export async function triagePrComments(
  args: TriagePrCommentsArgs,
): Promise<FlowResult<TriagePrCommentsData>> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const steps: FlowStep[] = [];
  const data: TriagePrCommentsData = {
    prsScanned: 0,
    commentsFound: 0,
    rescuesKicked: 0,
    prUrls: [],
  };

  // Hard-fail when resolveWorkspace can't find the workspace; never fall back to process.cwd().
  const ws = await resolveWorkspace(args.workspace);
  if (!ws.ok) {
    return finish(false, `workspace not found: ${ws.error ?? args.workspace}`);
  }
  const wsPath = ws.path;

  const auth = await ensureGhAuth();
  if (!auth.ok) {
    return finish(false, `gh auth: ${auth.error}`);
  }

  // Capture the original branch (and any uncommitted changes) so a
  // partial failure mid-iteration doesn't leave the workspace stuck on
  // a fix-up branch. We restore at the end (and on error) by checking
  // out the saved ref and `git stash pop`-ing if we stashed anything.
  const originalBranchRes = await git(
    ["rev-parse", "--abbrev-ref", "HEAD"],
    { cwd: wsPath },
  );
  const originalBranch = originalBranchRes.stdout.trim();
  let stashedThisRun = false;
  const dirtyAtStart = await git(["status", "--porcelain"], { cwd: wsPath });
  if (dirtyAtStart.stdout.trim()) {
    const stash = await git(
      ["stash", "push", "-u", "-m", "openclaw triage_pr_comments auto-stash"],
      { cwd: wsPath },
    );
    if (stash.code === 0) stashedThisRun = true;
  }
  const restoreOriginal = async (): Promise<void> => {
    let checkoutOk = true;
    if (originalBranch && originalBranch !== "HEAD") {
      const r = await git(["checkout", originalBranch], { cwd: wsPath });
      checkoutOk = r.code === 0;
      if (!checkoutOk) {
        // [D-22] If the user's original branch is gone (deleted, renamed),
        // a `git stash pop` would unpack the stash onto whichever fix-up
        // branch we ended up on, mixing PR-fix changes with the user's
        // unrelated work. Refuse to pop and surface a loud warning so the
        // operator can recover manually.
        console.warn(
          `[triage_pr_comments] could not restore original branch ${originalBranch}: ${r.stderr.trim()}. ` +
            `Stash entry left intact — recover with: \`git stash list\` then \`git checkout <branch> && git stash pop\`.`,
        );
      }
    }
    if (stashedThisRun && checkoutOk) {
      const popResult = await git(["stash", "pop"], { cwd: wsPath });
      if (popResult.code !== 0) {
        console.warn(
          `[triage_pr_comments] stash pop failed: ${popResult.stderr.trim()}. ` +
            `Recover with: \`git stash list\` then \`git stash pop\`.`,
        );
      }
    }
  };

  try {
  const list = await timeStep(steps, "gh pr list", async () => {
    const search = args.reviewer
      ? `review-requested:${args.reviewer}`
      : "review-requested:@me";
    const r = await gh(
      [
        "pr",
        "list",
        "--state",
        "open",
        "--search",
        search,
        "--json",
        "number,url,title,headRefName",
      ],
      { cwd: wsPath, timeoutMs: 30_000 },
    );
    if (r.code !== 0) return { ok: false, error: r.stderr };
    let parsed: PrSummary[] = [];
    try {
      parsed = JSON.parse(r.stdout) as PrSummary[];
    } catch {
      parsed = [];
    }
    return { ok: true, data: parsed, detail: `${parsed.length} PRs` };
  });
  if (!list.ok) return finish(false, list.error);
  const prs = (list.data as PrSummary[]) ?? [];
  data.prsScanned = prs.length;

  for (const pr of prs) {
    const view = await gh(
      ["pr", "view", String(pr.number), "--json", "comments,reviews"],
      { cwd: wsPath, timeoutMs: 30_000 },
    );
    if (view.code !== 0) continue;
    let payload: { comments?: PrComment[]; reviews?: { comments?: PrComment[] }[] } =
      {};
    try {
      payload = JSON.parse(view.stdout);
    } catch {
      continue;
    }
    const flat: PrComment[] = [];
    for (const c of payload.comments ?? []) flat.push(c);
    for (const review of payload.reviews ?? []) {
      for (const c of review.comments ?? []) flat.push(c);
    }
    data.commentsFound += flat.length;
    data.prUrls.push(pr.url);

    if (args.reportOnly || flat.length === 0) continue;

    const concat = flat
      .map(
        (c, i) =>
          `${i + 1}. ${c.path ? `${c.path}:${c.line ?? "?"} — ` : ""}${(c.body ?? "").trim()}`,
      )
      .join("\n");
    if (!concat.trim()) continue;

    // Check out the PR's branch first so Claude commits in the right place.
    const checkout = await gh(
      ["pr", "checkout", String(pr.number)],
      { cwd: wsPath, timeoutMs: 30_000 },
    );
    if (checkout.code !== 0) {
      steps.push({
        label: `gh pr checkout #${pr.number}`,
        ok: false,
        ms: 0,
        error: checkout.stderr.slice(0, 200),
      });
      continue;
    }
    const beforeSha = (
      await git(["rev-parse", "HEAD"], { cwd: wsPath })
    ).stdout.trim();

    const rescuePrompt = [
      `Reviewer left ${flat.length} comment(s) on ${pr.url} (branch ${pr.headRefName}).`,
      `Address each in turn. Commit fix-up commits on the CURRENT branch (already checked out).`,
      `Do NOT push or open a new PR — the orchestrator pushes after.`,
      "",
      "Comments:",
      concat,
    ].join("\n");
    const claude = await runClaudeOnce(rescuePrompt, { cwd: wsPath });
    if (claude.exitCode !== 0) {
      steps.push({
        label: `claude fix-up #${pr.number}`,
        ok: false,
        ms: claude.durationMs,
        error: claude.stderr.slice(0, 200),
      });
      continue;
    }

    // If Claude staged changes but didn't commit, auto-commit them.
    const dirty = await git(["status", "--porcelain"], { cwd: wsPath });
    if (dirty.stdout.trim()) {
      await git(["add", "-A"], { cwd: wsPath });
      await git(
        ["commit", "-m", `triage_pr_comments: address review on #${pr.number}`],
        { cwd: wsPath },
      );
    }

    const afterSha = (
      await git(["rev-parse", "HEAD"], { cwd: wsPath })
    ).stdout.trim();
    if (afterSha === beforeSha) {
      steps.push({
        label: `no commits added #${pr.number}`,
        ok: true,
        ms: 0,
      });
      continue;
    }

    // Push the fix-up commit.
    const push = await git(
      ["push", "origin", `HEAD:${pr.headRefName}`],
      { cwd: wsPath, timeoutMs: 90_000 },
    );
    if (push.code !== 0) {
      steps.push({
        label: `git push #${pr.number}`,
        ok: false,
        ms: 0,
        error: push.stderr.slice(0, 200),
      });
      continue;
    }
    data.rescuesKicked += 1;
    await ghPrComment(
      pr.url,
      `🤖 fix-up commit ${afterSha.slice(0, 8)} pushed by triage_pr_comments`,
      wsPath,
    );
    steps.push({
      label: `fix-up pushed #${pr.number}`,
      ok: true,
      ms: 0,
      detail: afterSha.slice(0, 8),
    });
  }

  await notify(
    "triage_pr_comments",
    args.notify,
    `Scanned ${data.prsScanned} PRs · ${data.commentsFound} comments · ${data.rescuesKicked} rescues kicked`,
  );
  return finish(true);
  } finally {
    // Always return the workspace to its starting branch + working state,
    // even on partial failure. Without this, the workspace can be left
    // stuck on the last PR's fix-up branch with stashed changes lost.
    try {
      await restoreOriginal();
    } catch (err) {
      console.warn(
        "[triage-pr-comments] failed to restore original branch:",
        (err as Error).message,
      );
    }
  }

  function finish(
    ok: boolean,
    error?: string,
  ): FlowResult<TriagePrCommentsData> {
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
