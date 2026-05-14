import { runClaudeOnce } from "@/lib/claude-spawn";
import {
  resolveWorkspace,
  git,
  isValidBranchName,
  pushRefspec,
  runScriptIfExists,
  notify,
  flowSlug,
  timeStep,
  tail,
  type FlowNotify,
  type FlowResult,
  type FlowStep,
} from "@/lib/flows/_base";
import { ensureGhAuth, ghPrCreate, ghPrDiff } from "@/lib/gh";
import { reviewDiff } from "@/lib/flows/review";

const VALID_SHA_RE = /^[0-9a-f]{40}$/i;
const VALID_BRANCH_RE = /^[A-Za-z0-9._/\-]+$/;

export interface RestoreFromShipFailureOpts {
  preSha: string;
  preBranch: string;
  exec: (cmd: string) => Promise<string>;
}

/**
 * [BUG_AUDIT #025] Restore the workspace to its pre-ship state.
 * Uses both branch name and commit SHA so restore works even when
 * HEAD is detached. Validates inputs before running git commands.
 * Must be awaited — not fire-and-forget.
 */
export async function restoreFromShipFailure(
  opts: RestoreFromShipFailureOpts,
): Promise<void> {
  const { preSha, preBranch, exec } = opts;
  if (!VALID_SHA_RE.test(preSha)) {
    throw new Error(
      `restoreFromShipFailure: preSha must be a 40-char hex SHA, got: "${preSha}"`,
    );
  }
  // preBranch may be empty (detached HEAD) — only validate if non-empty.
  if (preBranch && !VALID_BRANCH_RE.test(preBranch)) {
    throw new Error(
      `restoreFromShipFailure: preBranch contains invalid characters: "${preBranch}"`,
    );
  }
  await exec(`git reset --hard ${preSha}`);
  const checkoutTarget = preBranch || preSha;
  await exec(`git checkout ${checkoutTarget}`);
}

export interface ShipViaClaudeArgs {
  prompt: string;
  workspace?: string;
  branch?: string;
  base?: string;
  notify?: FlowNotify;
  force?: boolean;
}

export interface ShipViaClaudeData {
  workspace: string;
  branch: string;
  base: string;
  prUrl?: string;
  reviewSummary?: string;
  claudeOutputTail?: string;
}

export async function shipViaClaude(
  args: ShipViaClaudeArgs,
): Promise<FlowResult<ShipViaClaudeData>> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const steps: FlowStep[] = [];
  const branch = args.branch ?? flowSlug("ship-claude");
  // Validate the branch name before any git operation. A branch like
  // `+main` would otherwise be passed verbatim to `git push origin <name>`
  // and interpreted as a force-push refspec. The validator
  // also rejects the other refspec metacharacters (`-`, `:`, whitespace).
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
  // [D-14] Validate `base` with the same branch-name allowlist before
  // passing it to `gh pr create --base <base>`. gh interprets mid-arg flags,
  // so a value like `--config user.name=root` would slip through. The base
  // is otherwise a branch name (`main`, `develop`, etc.), so the same regex
  // applies. Empty string means "auto-detect" (handled below) and skips
  // validation.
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
  const data: ShipViaClaudeData = {
    workspace: "",
    branch,
    base: args.base ?? "",
  };

  // 1. Resolve workspace
  const ws = await resolveWorkspace(args.workspace);
  if (!ws.ok) {
    return await finish(false, `workspace: ${ws.error}`);
  }
  data.workspace = ws.path;
  steps.push({ label: "resolve workspace", ok: true, ms: 0, detail: ws.path });

  // 2. Pre-flight: dirty check + capture base + checkout new branch
  const status = await timeStep(steps, "git status check", async () => {
    const r = await git(["status", "--porcelain"], { cwd: data.workspace });
    if (r.code !== 0) return { ok: false, error: r.stderr };
    if (r.stdout.trim() && !args.force) {
      return {
        ok: false,
        error: "working tree is dirty (commit or pass force:true)",
      };
    }
    return { ok: true, detail: r.stdout.trim() ? "force: dirty" : "clean" };
  });
  if (!status.ok) return await finish(false, status.error);

  // [BUG_AUDIT #116] Capture the original HEAD ref BEFORE checkout so a
  // failure between checkout and final push (gates failed, claude
  // crashed, push rejected) leaves the workspace on the branch we
  // created — leaking state into the operator's repo. We restore the
  // original HEAD in `finish` below.
  //
  // [BUG_AUDIT #025] Capture BOTH the branch name AND the commit SHA.
  // `git rev-parse --abbrev-ref HEAD` returns "HEAD" in detached mode,
  // which is useless as a restore target. Use `git symbolic-ref --short`
  // for the branch name (empty if detached) and `git rev-parse HEAD` for
  // the commit SHA (always valid).
  let originalHead: string | null = null;
  let originalSha: string | null = null;
  const shaProbe = await git(["rev-parse", "HEAD"], { cwd: data.workspace });
  if (shaProbe.code === 0) {
    originalSha = shaProbe.stdout.trim();
  }
  const branchProbe = await git(
    ["symbolic-ref", "--short", "HEAD"],
    { cwd: data.workspace, allowFail: true },
  );
  if (branchProbe.code === 0) {
    originalHead = branchProbe.stdout.trim();
  }

  if (!data.base) {
    const head = await timeStep(steps, "capture base branch", async () => {
      if (originalHead) return { ok: true, data: originalHead, detail: originalHead };
      const r = await git(["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: data.workspace,
      });
      if (r.code !== 0) return { ok: false, error: r.stderr };
      return { ok: true, data: r.stdout.trim(), detail: r.stdout.trim() };
    });
    if (!head.ok) return await finish(false, head.error);
    data.base = (head.data as string) ?? "main";
  }

  const checkout = await timeStep(steps, `checkout ${data.branch}`, async () => {
    const r = await git(["checkout", "-b", data.branch], {
      cwd: data.workspace,
    });
    if (r.code !== 0) return { ok: false, error: r.stderr };
    return { ok: true };
  });
  if (!checkout.ok) return await finish(false, checkout.error);

  // 3. Implement via Claude Code
  const implement = await timeStep(steps, "claude code", async () => {
    const claudePrompt = [
      args.prompt,
      "",
      "When you finish: stage and commit your changes with a clear message.",
      "Do NOT push or open a PR — the orchestrator handles that.",
      "If you cannot complete the task, exit non-zero with a one-line reason.",
    ].join("\n");
    const result = await runClaudeOnce(claudePrompt, { cwd: data.workspace });
    data.claudeOutputTail = tail(result.output, 30);
    return {
      ok: result.exitCode === 0,
      detail: `exit ${result.exitCode} in ${result.durationMs}ms`,
      error:
        result.exitCode === 0 ? undefined : tail(result.stderr || result.output, 10),
    };
  });
  if (!implement.ok) return await finish(false, implement.error);

  // 3a. Commit any staged/unstaged changes Claude didn't commit; short-circuit if it fails (pre-commit hook, missing identity).
  const autoCommit = await timeStep(steps, "auto-commit if needed", async () => {
    const dirty = await git(["status", "--porcelain"], { cwd: data.workspace });
    if (!dirty.stdout.trim()) return { ok: true, detail: "nothing to commit" };
    const add = await git(["add", "-A"], { cwd: data.workspace });
    if (add.code !== 0) return { ok: false, error: add.stderr };
    const commit = await git(
      [
        "commit",
        "-m",
        `ship_via_claude_code: ${args.prompt.slice(0, 60)}`,
      ],
      { cwd: data.workspace },
    );
    if (commit.code !== 0) return { ok: false, error: commit.stderr };
    return { ok: true, detail: "auto-commit landed" };
  });
  if (!autoCommit.ok) return await finish(false, `auto-commit failed: ${autoCommit.error}`);

  // 4. Gates: typecheck + build (best effort, non-blocking unless they fail)
  const gates = await timeStep(steps, "gates: build + test", async () => {
    const out: string[] = [];
    for (const name of ["typecheck", "build"] as const) {
      const r = await runScriptIfExists(name, data.workspace);
      if (!r.ran) {
        out.push(`${name}: skipped (no script)`);
        continue;
      }
      out.push(
        `${name}: ${r.ok ? "PASS" : "FAIL"}\n${r.output.slice(-800)}`,
      );
      if (!r.ok) {
        return { ok: false, error: `${name} failed`, detail: out.join("\n\n") };
      }
    }
    return { ok: true, detail: out.join("\n") };
  });
  if (!gates.ok) return await finish(false, gates.error);

  // 5. Push + open PR
  const auth = await ensureGhAuth();
  if (!auth.ok) {
    return await finish(false, `gh auth: ${auth.error}`);
  }

  const push = await timeStep(steps, "git push", async () => {
    // Use explicit `HEAD:refs/heads/<branch>` refspec — even with the
    // branch-name validator in place, this guarantees the local HEAD
    // pushes to the literal branch name and never to a force-style
    // refspec.
    const r = await git(
      ["push", "-u", "origin", pushRefspec(data.branch)],
      { cwd: data.workspace, timeoutMs: 90_000 },
    );
    if (r.code !== 0) return { ok: false, error: r.stderr };
    return { ok: true };
  });
  if (!push.ok) return await finish(false, push.error);

  const pr = await timeStep(steps, "gh pr create", async () => {
    const r = await ghPrCreate({
      cwd: data.workspace,
      base: data.base,
      title: `ship_via_claude_code: ${args.prompt.slice(0, 60)}`,
      body: `Auto-shipped via the dashboard ship_via_claude_code flow.\n\nOriginal prompt:\n\n> ${args.prompt}`,
    });
    if (!r.ok) return { ok: false, error: r.error };
    data.prUrl = r.url;
    return { ok: true, detail: r.url };
  });
  if (!pr.ok) return await finish(false, pr.error);

  // 6. Review (best effort — never fails the flow)
  await timeStep(steps, "gh pr diff + LM review", async () => {
    if (!data.prUrl) return { ok: false, error: "no pr url" };
    const diff = await ghPrDiff(data.prUrl, data.workspace);
    if (!diff.ok || !diff.diff) {
      return { ok: false, error: diff.error };
    }
    const summary = await reviewDiff(diff.diff);
    data.reviewSummary = summary;
    return { ok: true, detail: summary.slice(0, 200) };
  });

  // 7. Notify
  await timeStep(steps, "notify", async () => {
    const summary = data.reviewSummary
      ? `PR opened\n\n${data.reviewSummary}`
      : `PR opened`;
    const r = await notify("ship_via_claude_code", args.notify, summary, data.prUrl);
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  });

  return await finish(true);

  async function finish(ok: boolean, error?: string): Promise<FlowResult<ShipViaClaudeData>> {
    // [BUG_AUDIT #116] Restore the original HEAD on failure paths so the
    // operator's workspace doesn't end up parked on the new branch (which
    // would silently leak state into their next session). We only do this
    // on failure — on success, the workspace SHOULD be on the new branch
    // because the PR was opened against it.
    //
    // [BUG_AUDIT #025] Use restoreFromShipFailure (awaited, not fire-and-forget).
    // The restore uses both the SHA (always valid) and branch name (for non-detached
    // HEAD) for correctness. We must have at least originalHead or originalSha to restore.
    if (!ok && originalHead && data.workspace) {
      // originalSha is captured alongside originalHead; fall back to originalHead
      // as restore target if SHA unavailable (should not happen in practice).
      const restoreSha = originalSha ?? originalHead;
      try {
        const execForRestore = async (cmd: string): Promise<string> => {
          // Parse the command for git: strip leading "git " prefix and pass args.
          const gitArgs = cmd.replace(/^git\s+/, "").split(/\s+/);
          const r = await git(gitArgs, { cwd: data.workspace, allowFail: true });
          if (r.code !== 0) {
            throw new Error(r.stderr || `git command failed: ${cmd}`);
          }
          return r.stdout;
        };
        // [BUG_AUDIT #025] When restoreSha is a valid 40-char SHA, use restoreFromShipFailure
        // for proper validation + reset --hard + checkout. Otherwise fall back to direct checkout.
        if (/^[0-9a-f]{40}$/i.test(restoreSha)) {
          await restoreFromShipFailure({
            preSha: restoreSha,
            preBranch: originalHead,
            exec: execForRestore,
          });
        } else {
          // Fallback: direct checkout (covers edge case where SHA probe failed).
          await git(["checkout", originalHead], { cwd: data.workspace, allowFail: true });
        }
      } catch (restoreErr) {
        console.warn(
          `[ship_via_claude_code] failed to restore HEAD to ${originalHead}: ${(restoreErr as Error).message}`,
        );
      }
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
