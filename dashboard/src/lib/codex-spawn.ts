import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

// BUG_AUDIT #046 — read CODEX_BIN at invocation time, not at import time.
// Capturing it as a module-level const meant rotating the env (e.g. via
// launchctl reload, or a test that points at a fixture binary) had no
// effect until the process restarted. The default points at the standard
// Homebrew install when nothing is set.
function codexBin(): string {
  return process.env.CODEX_BIN || "/opt/homebrew/bin/codex";
}

/**
 * BUG_AUDIT #039: Kill the entire process tree rooted at `pid`.
 *
 * 1. Uses `pgrep -P <pid>` recursively to enumerate descendants.
 * 2. SIGKILLs each descendant.
 * 3. SIGKILLs the parent.
 *
 * Non-fatal: if the process is already gone, errors are swallowed.
 * Exported so tests can verify it is called on timeout.
 */
export async function killTree(pid: number): Promise<void> {
  // Enumerate all descendants recursively via pgrep -P
  const descendants: number[] = [];
  const toVisit = [pid];
  while (toVisit.length > 0) {
    const parent = toVisit.shift()!;
    try {
      const { stdout } = await execFileP("pgrep", ["-P", String(parent)]);
      const childPids = stdout
        .trim()
        .split(/\s+/)
        .map(Number)
        .filter((n) => Number.isFinite(n) && n > 0);
      for (const cpid of childPids) {
        descendants.push(cpid);
        toVisit.push(cpid);
      }
    } catch {
      // pgrep exits non-zero when no children found — expected and safe to ignore.
    }
  }
  // Kill descendants first (leaves to root order), then the root
  for (const dpid of descendants.reverse()) {
    try { process.kill(dpid, "SIGKILL"); } catch { /* already gone */ }
  }
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

export interface CodexOptions {
  cwd?: string;
  model?: string;
  fullAuto?: boolean;
  /** Bypass all approval/sandbox prompts. EXTREMELY DANGEROUS — use only when running inside a controlled environment. */
  dangerous?: boolean;
  /** Pass --skip-git-repo-check so codex runs in non-repo dirs too. */
  skipGitCheck?: boolean;
  /** Time budget; kills the subprocess if exceeded. */
  timeoutMs?: number;
  /** Injectable killTree for tests — avoids spawning real processes. */
  _killTree?: (pid: number) => Promise<void>;
}

export interface CodexResult {
  output: string;
  stderr: string;
  lastMessage: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
}

/**
 * Run `codex exec` non-interactively with the given prompt. Reuses the user's
 * existing ChatGPT auth (no API key required). Returns the agent's full
 * stdout, the final message, stderr, and exit info.
 *
 * This is the fast equivalent of puppet_codex — no GUI, no clipboard, no
 * polling. Same backend (gpt-5.x-codex), drastically lower wall time.
 */
export async function runCodexOnce(
  prompt: string,
  opts: CodexOptions = {},
): Promise<CodexResult> {
  const watcherCallId = `run-codex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const { startWatching } = await import("@/lib/permission-watcher");
    startWatching(watcherCallId, "run_codex");
  } catch {
    /* watcher wiring failure must not break codex */
  }
  try {
    return await runCodexOnceInner(prompt, opts);
  } finally {
    try {
      const { stopWatching } = await import("@/lib/permission-watcher");
      stopWatching(watcherCallId);
    } catch {
      /* ignore */
    }
  }
}

/**
 * [BUG-D-69] Auth gate for `--dangerously-bypass-approvals-and-sandbox`.
 *
 * Requiring `CODEX_ALLOW_DANGEROUS=1` ensures a single misconfigured caller
 * (e.g. an API route that forwards a user-controlled boolean) cannot escalate
 * to host-takeover. The env flag must be set deliberately at process start;
 * setting it from within a request is a code smell and explicit. We also
 * record an audit event so dangerous spawns are visible in forensics.
 */
function assertDangerousAllowedAndAudit(opts: {
  cwd?: string;
  model?: string;
}): void {
  if (process.env.CODEX_ALLOW_DANGEROUS !== "1") {
    throw new Error(
      "codex-spawn: dangerous=true requested but CODEX_ALLOW_DANGEROUS=1 is not set; refusing to forward --dangerously-bypass-approvals-and-sandbox",
    );
  }
  // Best-effort audit; never let a logging hiccup block a legitimate
  // dangerous spawn (the env-flag check is the actual gate).
  try {
    // Lazy import so test doubles / boot order can't deadlock on this path.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getAudit } = require("@/lib/audit-log") as typeof import("@/lib/audit-log");
    getAudit().record({
      id: `codex:dangerous:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      sessionId: "codex-spawn-dangerous",
      parentId: null,
      timestamp: new Date().toISOString(),
      actor: "system",
      actionType: "decision",
      text: `[codex-spawn] dangerous=true spawn (cwd=${opts.cwd ?? "<inherit>"} model=${opts.model ?? "<default>"})`,
      raw: { cwd: opts.cwd, model: opts.model, pid: process.pid },
    });
  } catch {
    /* audit best-effort; do not block dangerous-spawn path */
  }
}

async function runCodexOnceInner(
  prompt: string,
  opts: CodexOptions = {},
): Promise<CodexResult> {
  const start = Date.now();
  // [BUG-D-69] Gate dangerous bypass behind explicit env flag + audit event.
  // Throw BEFORE building args / spawning so a misconfigured caller can't
  // accidentally escape the sandbox.
  if (opts.dangerous) {
    assertDangerousAllowedAndAudit({ cwd: opts.cwd, model: opts.model });
  }
  const args: string[] = [
    "exec",
    "--color",
    "never",
  ];
  if (opts.skipGitCheck) args.push("--skip-git-repo-check");
  if (opts.cwd) args.push("--cd", opts.cwd);
  if (opts.model) args.push("--model", opts.model);
  if (opts.fullAuto) args.push("--full-auto");
  if (opts.dangerous) args.push("--dangerously-bypass-approvals-and-sandbox");

  // Pipe prompt via stdin to avoid argv-length / quoting issues with long
  // prompts and to mirror runClaude's contract.
  args.push("-"); // explicit stdin marker

  const child = spawn(codexBin(), args, {
    cwd: opts.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  });

  // stdin had no error listener, so EPIPE (Codex exited early)
  // crashed the parent process. Catch it and proceed to wait for exit.
  child.stdin.on("error", () => {
    /* swallow EPIPE / ECONNRESET on stdin if Codex died before reading */
  });
  try {
    child.stdin.write(prompt);
    child.stdin.end();
  } catch {
    /* same as above — child gone */
  }

  // cap stdout/stderr accumulation. A Codex invocation that
  // floods output (debug logs, infinite loop) used to grow the parent
  // process unboundedly. 32 MiB per stream is generous and matches the
  // gbrain cap; anything larger gets truncated with a marker.
  const MAX_BYTES = 32 * 1024 * 1024;
  let stdout = "";
  let stderr = "";
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let timedOut = false;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c: string) => {
    if (stdoutTruncated) return;
    if (stdout.length + c.length > MAX_BYTES) {
      stdout += c.slice(0, MAX_BYTES - stdout.length) + "\n[output truncated]";
      stdoutTruncated = true;
    } else {
      stdout += c;
    }
  });
  child.stderr.on("data", (c: string) => {
    if (stderrTruncated) return;
    if (stderr.length + c.length > MAX_BYTES) {
      stderr += c.slice(0, MAX_BYTES - stderr.length) + "\n[stderr truncated]";
      stderrTruncated = true;
    } else {
      stderr += c;
    }
  });

  const timeoutMs = opts.timeoutMs ?? 5 * 60 * 1000;
  // BUG_AUDIT #039: use killTree (injectable via _killTree for tests) so the
  // full process tree is killed on timeout, not just the immediate child.
  const doKillTree = opts._killTree ?? killTree;
  const exitCode: number = await new Promise<number>((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      const pid = child.pid;
      if (pid !== undefined) {
        // BUG_AUDIT #039: kill the entire process tree so tool subprocesses
        // (e.g. `sleep 60` spawned by a tool run) don't linger. Always SIGKILL
        // the direct child first (synchronously) so the close event fires; then
        // kill descendants asynchronously.
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        doKillTree(pid).catch(() => { /* ignore errors from tree kill */ });
      } else {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(typeof code === "number" ? code : 1);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      stderr += `\n[spawn error] ${(err as Error).message}`;
      resolve(1);
    });
  });

  return {
    output: stdout,
    stderr,
    lastMessage: extractLastMessage(stdout),
    exitCode,
    durationMs: Date.now() - start,
    timedOut,
  };
}

/**
 * Codex's plain-text exec output is structured as a stream of "[date]
 * <event>" lines followed by the assistant's final message after a "codex"
 * heading. Pull out just the assistant's last message for clean display.
 */
function extractLastMessage(out: string): string {
  // Look for the final block beginning with a line of "codex" (the model's
  // own header). Strip ANSI just in case --color=never was ignored.
  const stripped = out.replace(/\[[0-9;]*m/g, "");
  const lines = stripped.split(/\r?\n/);
  let lastIdx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].trim().toLowerCase() === "codex") {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx === -1) return stripped.trim();
  return lines.slice(lastIdx + 1).join("\n").trim();
}
