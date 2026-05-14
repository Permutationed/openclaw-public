/**
 * Shared git helper used by both `/api/actions/git` and the chat tool's
 * `git_op`. Previously the chat tool issued an in-process HTTP self-fetch
 * against `/api/actions/git`, which is auth-gated — without forwarding
 * cookies/bearer the call would fail auth, but chat reported `ok: true`
 * regardless. The fix is to call the same backend code directly so there is
 * no auth boundary to forge through, and so failures actually reach the
 * caller.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { env } from "@/lib/env";

const execFileP = promisify(execFile);

const REPO = process.env.OPENCLAW_GIT_REPO || env.OPENCLAW_DIR;

export interface GitResult {
  ok: boolean;
  out: string;
  err: string;
  code: number;
}

export interface GitStatusPayload {
  repo: string;
  branch: string;
  status: string;
  statusLines: number;
  diffStat: string;
  log: string;
  remote: string;
  /** M3 followup: aggregate of the underlying git invocations. False if any sub-command failed (not a repo, no remote, etc.). */
  ok: boolean;
  /** Per-step error messages when ok=false. Empty when all sub-commands succeeded. */
  errors: { step: string; err: string }[];
}

export function getGitRepoPath(): string {
  return REPO;
}

/**
 * x-outbound audit fix: reject `-`-prefixed entries (which `git add` would
 * interpret as flags) and NUL chars, then pass paths after `--` so a
 * CLI-style "--" terminator can't be smuggled in.
 */
export function sanitizeGitPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const p of raw) {
    if (typeof p !== "string") continue;
    if (p.startsWith("-")) continue;
    if (p.includes("\0")) continue;
    out.push(p);
  }
  return out;
}

export async function git(args: string[]): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileP("git", args, {
      cwd: REPO,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, out: stdout, err: stderr, code: 0 };
  } catch (e) {
    const x = e as Error & { code?: number; stdout?: string; stderr?: string };
    return {
      ok: false,
      out: x.stdout ?? "",
      err: (x.stderr ?? x.message ?? "").toString(),
      code: typeof x.code === "number" ? x.code : 1,
    };
  }
}

export async function gitStatusPayload(): Promise<GitStatusPayload> {
  const [status, diffStat, log, branch, remote] = await Promise.all([
    git(["status", "--short"]),
    git(["diff", "--stat", "HEAD"]),
    git(["log", "--oneline", "-10"]),
    git(["rev-parse", "--abbrev-ref", "HEAD"]),
    git(["remote", "-v"]),
  ]);
  // M3 followup: previously this discarded the ok flag from each sub-call,
  // so a "not a git repo" / permissions failure returned a degraded payload
  // and chat reported ok:true. Aggregate the flags so callers can fail
  // loudly. We treat "remote -v" failure as non-fatal since not every repo
  // has a remote — but every other sub-call IS load-bearing.
  const steps: { step: string; r: GitResult }[] = [
    { step: "status", r: status },
    { step: "diff", r: diffStat },
    { step: "log", r: log },
    { step: "rev-parse", r: branch },
  ];
  const errors = steps
    .filter((s) => !s.r.ok)
    .map((s) => ({ step: s.step, err: s.r.err.trim() || `exit ${s.r.code}` }));
  return {
    repo: REPO,
    branch: branch.out.trim() || "(none)",
    status: status.out,
    statusLines: status.out.split("\n").filter(Boolean).length,
    diffStat: diffStat.out,
    log: log.out,
    remote: remote.out,
    ok: errors.length === 0,
    errors,
  };
}
