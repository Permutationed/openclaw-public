import { promises as fsp, existsSync, statSync } from "node:fs";
import { isAbsolute, join, basename } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { env } from "@/lib/env";
import { sendTelegram } from "@/lib/channels/telegram";

const execFileP = promisify(execFile);

export interface FlowStep {
  label: string;
  ok: boolean;
  ms: number;
  detail?: string;
  error?: string;
}

export interface FlowNotify {
  channel: "telegram" | "email" | "x" | "linkedin";
  recipient: string;
}

export interface FlowResult<T = unknown> {
  ok: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  steps: FlowStep[];
  data?: T;
  error?: string;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export async function timeStep<T>(
  steps: FlowStep[],
  label: string,
  fn: () => Promise<{ ok: boolean; detail?: string; data?: T; error?: string }>,
): Promise<{ ok: boolean; data?: T; error?: string }> {
  const start = Date.now();
  try {
    const r = await fn();
    steps.push({
      label,
      ok: r.ok,
      ms: Date.now() - start,
      detail: r.detail,
      error: r.error,
    });
    return { ok: r.ok, data: r.data, error: r.error };
  } catch (err) {
    const error = (err as Error).message;
    steps.push({ label, ok: false, ms: Date.now() - start, error });
    return { ok: false, error };
  }
}

export interface ResolvedWorkspace {
  ok: true;
  path: string;
}
export interface UnresolvedWorkspace {
  ok: false;
  error: string;
  candidates?: string[];
}

// Conductor workspaces nest as `<project>/<workspace>`; scan two levels deep so `openclaw/seattle` resolves.
const CONDUCTOR_ROOT = join(/* turbopackIgnore: true */ env.HOME, "conductor", "workspaces");
const CONDUCTOR_OPENCLAW_LEGACY = join(/* turbopackIgnore: true */ env.HOME, "conductor", "workspaces", ".openclaw");

// [D-12] Per-FS-call timeout. iCloud-backed `~/Documents` can stall for tens
// of seconds when the daemon is offline; without a per-call cap, a single
// hung readdir blocks the entire scheduler tick. Same pattern used in
// chat/route.ts for cwd resolution.
const FS_CALL_TIMEOUT_MS = 1_500;
async function withFsTimeout<T>(p: Promise<T>, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, FS_CALL_TIMEOUT_MS);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref?: () => void }).unref?.();
    }
    p.then(
      (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

export async function resolveWorkspace(
  input: string | undefined,
): Promise<ResolvedWorkspace | UnresolvedWorkspace> {
  if (!input || !input.trim()) {
    return { ok: true, path: process.env.PWD ?? process.cwd() };
  }
  const expand = (p: string): string =>
    p.startsWith("~/")
      ? join(/* turbopackIgnore: true */ env.HOME, p.slice(2))
      : p === "~"
        ? env.HOME
        : p;
  const tried = expand(input.trim());
  if (
    isAbsolute(tried) &&
    existsSync(/* turbopackIgnore: true */ tried) &&
    statSync(/* turbopackIgnore: true */ tried).isDirectory()
  ) {
    return { ok: true, path: tried };
  }
  // Direct path-suffix match: e.g. "openclaw/seattle" → ~/conductor/workspaces/openclaw/seattle.
  const directHit = join(/* turbopackIgnore: true */ CONDUCTOR_ROOT, tried);
  if (
    existsSync(/* turbopackIgnore: true */ directHit) &&
    statSync(/* turbopackIgnore: true */ directHit).isDirectory()
  ) {
    return { ok: true, path: directHit };
  }

  const target = basename(tried).toLowerCase();
  const roots = [
    CONDUCTOR_ROOT,
    CONDUCTOR_OPENCLAW_LEGACY,
    env.HOME,
    join(/* turbopackIgnore: true */ env.HOME, "Projects"),
    join(/* turbopackIgnore: true */ env.HOME, "projects"),
    join(/* turbopackIgnore: true */ env.HOME, "code"),
    join(/* turbopackIgnore: true */ env.HOME, "Code"),
    join(/* turbopackIgnore: true */ env.HOME, "dev"),
    join(/* turbopackIgnore: true */ env.HOME, "src"),
    join(/* turbopackIgnore: true */ env.HOME, "Documents"),
    join(/* turbopackIgnore: true */ env.HOME, "Developer"),
  ];
  const candidates: string[] = [];
  // Two levels deep under conductor/workspaces, one elsewhere. Async fs so iCloud-backed dirs don't stall the scheduler.
  for (const root of roots) {
    try {
      if (!existsSync(/* turbopackIgnore: true */ root)) continue;
      const isConductorTree = root === CONDUCTOR_ROOT || root === CONDUCTOR_OPENCLAW_LEGACY;
      const maxDepth = isConductorTree ? 2 : 1;
      const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
      while (stack.length) {
        const { dir, depth } = stack.pop()!;
        // [D-12] Per-call timeout so an iCloud-stalled readdir doesn't pin
        // the scheduler tick. Treat timeout the same as ENOENT: skip dir.
        const entries = await withFsTimeout<string[]>(fsp.readdir(/* turbopackIgnore: true */ dir), []);
        for (const entry of entries) {
          if (entry.startsWith(".") && !isConductorTree) continue;
          const full = join(/* turbopackIgnore: true */ dir, entry);
          // [D-12] Same per-call timeout for stat. Returning `null` mirrors
          // the existing skip-on-error semantics.
          const st = await withFsTimeout<{ isDirectory: () => boolean } | null>(
            fsp.stat(/* turbopackIgnore: true */ full).then((s) => s as { isDirectory: () => boolean }),
            null,
          );
          if (!st || !st.isDirectory()) continue;
          if (entry.toLowerCase() === target) {
            return { ok: true, path: full };
          }
          if (entry.toLowerCase().includes(target)) {
            candidates.push(full);
          }
          if (depth + 1 < maxDepth) {
            stack.push({ dir: full, depth: depth + 1 });
          }
        }
      }
    } catch {
      /* skip */
    }
  }
  return {
    ok: false,
    error: `workspace not found: ${input}`,
    candidates: candidates.slice(0, 5),
  };
}

export async function git(
  args: string[],
  opts: { cwd: string; timeoutMs?: number; allowFail?: boolean } = {
    cwd: process.env.PWD ?? process.cwd(),
  },
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileP("git", args, {
      cwd: opts.cwd,
      timeout: opts.timeoutMs ?? 60_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { stdout, stderr, code: 0 };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
    };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? String(e.message ?? e),
      code: typeof e.code === "number" ? e.code : 1,
    };
  }
}

export async function runScriptIfExists(
  name: "build" | "test" | "lint" | "typecheck",
  cwd: string,
  timeoutMs = 240_000,
): Promise<{ ran: boolean; ok: boolean; output: string }> {
  let pkg: { scripts?: Record<string, string> } | null = null;
  try {
    pkg = JSON.parse(
      await fsp.readFile(join(/* turbopackIgnore: true */ cwd, "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
  } catch {
    return { ran: false, ok: true, output: "(no package.json)" };
  }
  if (!pkg.scripts || !pkg.scripts[name]) {
    return { ran: false, ok: true, output: `(no ${name} script)` };
  }
  try {
    const { stdout, stderr } = await execFileP("npm", ["run", name], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { ran: true, ok: true, output: tail(stdout || stderr) };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
    };
    return {
      ran: true,
      ok: false,
      output: tail((e.stderr ?? "") + (e.stdout ?? "")),
    };
  }
}

export function tail(s: string, lines = 30): string {
  const arr = s.split(/\r?\n/);
  return arr.slice(-lines).join("\n");
}

export async function notify(
  flow: string,
  notifyTo: FlowNotify | undefined,
  body: string,
  link?: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!notifyTo) return { ok: true };
  if (notifyTo.channel === "telegram") {
    const r = await sendTelegram({
      chatId: notifyTo.recipient,
      text: `[${flow}] ${body}`,
      link,
    });
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  }
  // D-119: Loud failure for non-telegram channels with no wired vendor.
  // Caller may not check the return value; log so the misconfig is visible
  // in the dashboard log alongside the timed-step record.
  const errMsg = `notify channel '${notifyTo.channel}' has no real send vendor wired (flow=${flow})`;
  console.warn(`[notify] ${errMsg}`);
  return {
    ok: false,
    error: errMsg,
  };
}

export function flowSlug(prefix: string): string {
  // [BUG_AUDIT #141] Include seconds AND a short random suffix so two
  // ship_via_* invocations triggered within the same minute (e.g. the
  // scheduler refiring after a quick failure, or a manual invocation
  // overlapping a cron tick) don't collide on `git checkout -b <slug>`.
  // Format: YYYYMMDDHHMMSS-<6 hex>.
  const iso = new Date().toISOString();
  const ts = iso.replace(/[-:T]/g, "").slice(0, 14); // 14 chars = YYYYMMDDHHMMSS
  // 6 random hex chars = 24 bits of entropy — collision-resistant for any
  // realistic concurrent burst even within the same second.
  const rand = Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0");
  return `${prefix}-${ts}-${rand}`;
}

/**
 * Validate a git branch name supplied via flow args before it's spliced
 * into a `git push origin <branch>` command. Rejects refspec metacharacters
 * (leading `+`/`-`, `:`, whitespace, etc.) so a branch like `+main` cannot
 * be silently interpreted as a force-push refspec.
 *
 * Allowed: ASCII alphanumerics, dot, dash, underscore, slash. No leading
 * dot, dash, plus, or colon.
 */
const BRANCH_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,254}$/;

export function isValidBranchName(name: string): boolean {
  if (!name) return false;
  if (!BRANCH_NAME_RE.test(name)) return false;
  // git also disallows `..`, leading `/`, trailing `.lock`, and refs that
  // look like SHAs — these are belt-and-suspenders rejections.
  if (name.includes("..")) return false;
  if (name.endsWith(".lock")) return false;
  if (name.startsWith(".") || name.endsWith(".")) return false;
  return true;
}

/**
 * Build the explicit refspec form `HEAD:refs/heads/<branch>` for `git push`.
 * Forces the remote ref-name to match exactly, so even if the validator is
 * extended to permit something git treats specially (e.g. namespaces),
 * the local HEAD still pushes to the literal branch name.
 */
export function pushRefspec(branch: string): string {
  return `HEAD:refs/heads/${branch}`;
}
