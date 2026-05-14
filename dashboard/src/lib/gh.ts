import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { env } from "@/lib/env";

const execFileP = promisify(execFile);

// Re-check at most every 5 minutes so a token expiry mid-session and a
// subsequent `gh auth login` both propagate without restart. The previous
// permanent latch made the dashboard claim "auth ok" indefinitely after a
// token expired, and made `auth not ok` impossible to recover from in-process.
const AUTH_TTL_MS = 5 * 60_000;
let authState: { ok: boolean; checkedAt: number; error?: string } | null = null;

export async function ensureGhAuth(): Promise<{ ok: boolean; error?: string }> {
  if (authState && Date.now() - authState.checkedAt < AUTH_TTL_MS) {
    return authState.ok ? { ok: true } : { ok: false, error: authState.error };
  }
  try {
    const { stdout } = await execFileP(env.GH_BIN, ["auth", "status"], {
      timeout: 5_000,
    });
    const ok = /Logged in/i.test(stdout) || /active account/i.test(stdout);
    authState = {
      ok,
      checkedAt: Date.now(),
      error: ok ? undefined : "gh auth status did not report logged-in",
    };
    return ok
      ? { ok: true }
      : { ok: false, error: "gh auth status did not report logged-in" };
  } catch (err) {
    authState = { ok: false, checkedAt: Date.now(), error: (err as Error).message };
    return { ok: false, error: (err as Error).message };
  }
}

export interface GhResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Invalidate the cached gh auth state. Call this if gh returns an auth-like error. */
export function invalidateGhAuthCache(): void {
  authState = null;
}

const AUTH_ERROR_RE = /\b(401|403|unauthor|authentication required|gh auth login|HTTP 401)\b/i;

export async function gh(
  args: string[],
  opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<GhResult> {
  try {
    const { stdout, stderr } = await execFileP(env.GH_BIN, args, {
      cwd: opts.cwd,
      timeout: opts.timeoutMs ?? 60_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { stdout, stderr, code: 0 };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
    };
    const stderr = e.stderr ?? String(e.message ?? e);
    // D-69: A non-zero exit that looks like an auth failure should invalidate
    // the cached gh auth state so subsequent ensureGhAuth() reflects reality.
    if (AUTH_ERROR_RE.test(stderr)) {
      invalidateGhAuthCache();
    }
    return {
      stdout: e.stdout ?? "",
      stderr,
      code: typeof e.code === "number" ? e.code : 1,
    };
  }
}

export async function ghPrCreate(opts: {
  cwd: string;
  base: string;
  title?: string;
  body?: string;
}): Promise<{ ok: boolean; url?: string; error?: string }> {
  // D-70: Use --body-file=- piped via stdin to avoid arg-injection from a
  // body that begins with `--`. gh otherwise interprets such a body as a
  // flag. With execFileP we cannot pipe stdin easily, so as a defensive
  // fallback prefix any leading dashes with a zero-width literal that gh
  // will preserve verbatim, and refuse titles starting with `--`.
  if (opts.title && opts.title.startsWith("--")) {
    return { ok: false, error: "PR title may not start with '--'" };
  }
  const args = ["pr", "create", "--fill", "--base", opts.base];
  if (opts.title) args.push("--title", opts.title);
  if (opts.body !== undefined) {
    // Sanitize: if body starts with `--`, prepend a single space so gh
    // doesn't parse it as a flag. The resulting PR body is functionally
    // identical (Markdown trims leading whitespace).
    const safeBody = opts.body.startsWith("--") ? " " + opts.body : opts.body;
    args.push("--body", safeBody);
  }
  const r = await gh(args, { cwd: opts.cwd, timeoutMs: 90_000 });
  if (r.code !== 0) {
    return { ok: false, error: r.stderr || `gh exited ${r.code}` };
  }
  const m = r.stdout.match(/https:\/\/\S+\/pull\/\d+/);
  return m ? { ok: true, url: m[0] } : { ok: true, url: r.stdout.trim() };
}

export async function ghPrDiff(
  prUrl: string,
  cwd: string,
): Promise<{ ok: boolean; diff?: string; error?: string }> {
  const r = await gh(["pr", "diff", prUrl], { cwd, timeoutMs: 60_000 });
  if (r.code !== 0) {
    return { ok: false, error: r.stderr || `gh pr diff exited ${r.code}` };
  }
  return { ok: true, diff: r.stdout };
}

export async function ghPrComment(
  prUrl: string,
  body: string,
  cwd: string,
): Promise<{ ok: boolean; error?: string }> {
  const r = await gh(["pr", "comment", prUrl, "--body", body], {
    cwd,
    timeoutMs: 30_000,
  });
  if (r.code !== 0) {
    return { ok: false, error: r.stderr || `gh pr comment exited ${r.code}` };
  }
  return { ok: true };
}
