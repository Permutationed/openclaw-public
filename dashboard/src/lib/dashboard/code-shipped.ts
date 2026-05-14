import { execFileSync } from "node:child_process";
import { env } from "@/lib/env";

export type CodeShipped = {
  locAdded: number;
  locDeleted: number;
  commits24h: number;
  prsMerged7d: number;
  streakDays: number;
};

let warnedFailure = false;
let cachedGitCwd: string | null | undefined;

function gitOutput(args: string[], cwd: string, timeout = 1500): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    timeout,
    cwd,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function resolveGitCwd(): string | null {
  if (cachedGitCwd !== undefined) return cachedGitCwd;
  const candidates = [
    process.env.OPENCLAW_GIT_REPO,
    process.cwd(),
    env.OPENCLAW_DIR,
  ].filter((value): value is string => Boolean(value));

  for (const cwd of candidates) {
    try {
      gitOutput(["rev-parse", "--show-toplevel"], cwd, 1000);
      cachedGitCwd = cwd;
      return cwd;
    } catch {
      /* try the next candidate */
    }
  }

  cachedGitCwd = null;
  return null;
}

export function __resetCodeShippedForTests(): void {
  warnedFailure = false;
  cachedGitCwd = undefined;
}

function safeGit(args: string[]): string {
  const cwd = resolveGitCwd();
  if (!cwd) return "";
  try {
    return gitOutput(args, cwd);
  } catch (err) {
    if (!warnedFailure) {
      warnedFailure = true;
      console.warn(`[code-shipped] git command failed (further failures suppressed): ${(err as Error).message}`);
    }
    return "";
  }
}

function safeGh(args: string[]): string {
  const cwd = resolveGitCwd();
  if (!cwd) return "";
  try {
    return execFileSync("gh", args, {
      encoding: "utf8",
      timeout: 3000,
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}

export function codeShipped(): CodeShipped {
  const numstat = safeGit([
    "log",
    "--since=24 hours ago",
    "--numstat",
    "--pretty=format:",
  ]);
  let locAdded = 0;
  let locDeleted = 0;
  for (const line of numstat.split("\n")) {
    const [add, del] = line.split("\t");
    if (!add || add === "-") continue;
    locAdded += Number(add) || 0;
    locDeleted += Number(del) || 0;
  }

  const commits = safeGit([
    "log",
    "--since=24 hours ago",
    "--oneline",
  ]).trim();
  const commits24h = commits ? commits.split("\n").length : 0;

  const days = safeGit([
    "log",
    "--since=60 days ago",
    "--format=%cs",
  ])
    .split("\n")
    .filter(Boolean);
  const uniq = new Set(days);
  let streakDays = 0;
  const today = new Date();
  for (let i = 0; i < 60; i++) {
    const d = new Date(today.getTime() - i * 86_400_000)
      .toISOString()
      .slice(0, 10);
    if (uniq.has(d)) streakDays++;
    else break;
  }

  const since = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
  const prJson = safeGh([
    "pr",
    "list",
    "--state",
    "merged",
    "--search",
    `merged:>=${since}`,
    "--json",
    "number",
    "--limit",
    "100",
  ]);
  let prsMerged7d = 0;
  try {
    prsMerged7d = JSON.parse(prJson || "[]").length;
  } catch {
    prsMerged7d = 0;
  }

  return { locAdded, locDeleted, commits24h, prsMerged7d, streakDays };
}
