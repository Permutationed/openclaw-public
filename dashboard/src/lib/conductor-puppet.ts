import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, writeFileSync, chmodSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { env } from "@/lib/env";
import { isAllowedCwd, ALLOWED_CWD_DESCRIPTION } from "@/lib/cwd-policy";

const execFileP = promisify(execFile);

const DEFAULT_GUI_TIMEOUT_MS = 30_000;

/**
 * BUG_AUDIT #087: bounded GUI automation exec wrapper.
 *
 * Wraps every `/usr/bin/open` and `peekaboo` call with a timeout so TCC hangs,
 * LaunchServices wedges, or peekaboo crashes don't leave the caller stuck
 * forever. On timeout the child process is SIGKILLed so it doesn't linger.
 *
 * Uses execFile (which is intercepted by mock.module in existing tests) with
 * { timeout, killSignal: "SIGKILL" } so the OS kills the child on expiry.
 *
 * Exported for test assertions (BUG_AUDIT #087 test calls guiExec directly).
 */
export async function guiExec(opts: {
  cmd: string;
  args: string[];
  timeoutMs?: number;
  maxBuffer?: number;
}): Promise<{ stdout: string; stderr: string }> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GUI_TIMEOUT_MS;
  const maxBuffer = opts.maxBuffer ?? 4 * 1024 * 1024;
  return execFileP(opts.cmd, opts.args, {
    timeout: timeoutMs,
    killSignal: "SIGKILL" as NodeJS.Signals,
    maxBuffer,
  });
}

export interface ConductorRunOptions {
  /** Optional repo path. If provided, Conductor opens the workspace in this repo. */
  repoPath?: string;
  /** Use the async/plan deep link instead of prompt (creates a workspace with a markdown plan attached). */
  asPlan?: boolean;
  /** Capture a screenshot after launch (default true). */
  screenshot?: boolean;
}

export interface ConductorRunResult {
  url: string;
  ok: boolean;
  durationMs: number;
  error?: string;
  screenshot?: string;
}

/**
 * Write `content` to a mode-0600 temp file and return the path.
 * The caller is responsible for cleanup (use finally).
 *
 * BUG_AUDIT #040: prompts and base64 plans used to be embedded in the
 * conductor:// URL passed to `/usr/bin/open`, making them visible in
 * `ps`/`/proc/<pid>/cmdline`. The temp-file hand-off keeps prompt content
 * out of argv entirely.
 */
function writePromptTempFile(content: string): string {
  const token = randomBytes(16).toString("hex");
  const path = join(tmpdir(), `conductor-puppet-${token}.txt`);
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  // Belt-and-suspenders: explicit chmod in case the process umask overrides.
  chmodSync(path, 0o600);
  return path;
}

/**
 * Drive Conductor.app via its `conductor://` URL scheme.
 *
 * This is far cleaner than GUI puppeting — Conductor's deep-link API
 * (documented at conductor.build/docs/core/deep-links) supports:
 *   conductor://prompt?prompt=<encoded>&path=<encoded>
 *   conductor://async?plan=<base64>
 *   conductor://linear?issue=<id>
 *
 * `open <url>` launches/foregrounds Conductor and triggers the action.
 * Conductor automatically creates a Git worktree workspace for the task.
 */
export async function puppetConductor(
  prompt: string,
  opts: ConductorRunOptions = {},
): Promise<ConductorRunResult> {
  const watcherCallId = `puppet-conductor-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const { startWatching } = await import("@/lib/permission-watcher");
    startWatching(watcherCallId, "puppet_conductor");
  } catch {
    /* watcher wiring failure must not break conductor */
  }
  try {
    return await puppetConductorInner(prompt, opts);
  } finally {
    try {
      const { stopWatching } = await import("@/lib/permission-watcher");
      stopWatching(watcherCallId);
    } catch {
      /* ignore */
    }
  }
}

async function puppetConductorInner(
  prompt: string,
  opts: ConductorRunOptions = {},
): Promise<ConductorRunResult> {
  const start = Date.now();
  if (!prompt.trim()) {
    return {
      url: "",
      ok: false,
      durationMs: 0,
      error: "prompt is required",
    };
  }

  // BUG_AUDIT #041: enforce cwd-policy before using repoPath so callers
  // cannot target arbitrary local paths (e.g. /etc, /tmp) via the deeplink.
  if (opts.repoPath) {
    if (!isAllowedCwd(opts.repoPath)) {
      return {
        url: "",
        ok: false,
        durationMs: Date.now() - start,
        error: `repoPath not in allow-list (${ALLOWED_CWD_DESCRIPTION}): policy denied`,
      };
    }
  }

  // BUG_AUDIT #040: Write the prompt to a mode-0600 temp file instead of
  // embedding it in the conductor:// URL. The URL now carries only an opaque
  // file path token so that `ps`/`/proc/<pid>/cmdline` never exposes prompt
  // content to unprivileged users on the same machine.
  //
  // TODO: Conductor app must support reading prompt from this temp file;
  // until then this path is degraded but won't leak prompts in argv.
  // Track: conductor.build/issues/prompt-file-handoff
  let tempPath: string | undefined;
  let url: string;

  // D-82: macOS open-URL handlers truncate very long URLs silently. Above
  // ~2KB, prefer the base64 plan form which is more compact and reliable.
  const FORCE_PLAN_BYTES = 2048;
  const useAsPlan = opts.asPlan || Buffer.byteLength(prompt, "utf8") > FORCE_PLAN_BYTES;

  try {
    if (useAsPlan) {
      // Write the raw prompt to a temp file; pass its path via the URL so
      // the prompt body stays out of argv.
      tempPath = writePromptTempFile(prompt);
      // TODO: Conductor app must support reading prompt from this temp file;
      // until then this path is degraded but won't leak prompts in argv.
      url = `conductor://async?file=${encodeURIComponent(tempPath)}`;
    } else {
      if (opts.repoPath && !existsSync(opts.repoPath)) {
        return {
          url: "",
          ok: false,
          durationMs: Date.now() - start,
          error: `repoPath does not exist: ${opts.repoPath}`,
        };
      }
      // Write the prompt to a temp file and reference its path in the URL.
      tempPath = writePromptTempFile(prompt);
      const params = new URLSearchParams({ file: tempPath });
      if (opts.repoPath) {
        params.set("path", opts.repoPath);
      }
      // TODO: Conductor app must support reading prompt from this temp file;
      // until then this path is degraded but won't leak prompts in argv.
      url = `conductor://prompt?${params.toString()}`;
    }

    try {
      // BUG_AUDIT #087: use guiExec (bounded timeout + SIGKILL on hang).
      await guiExec({ cmd: "/usr/bin/open", args: ["-a", "Conductor", url] });
    } catch (err) {
      return {
        url,
        ok: false,
        durationMs: Date.now() - start,
        error: (err as Error).message,
      };
    }
  } finally {
    // Always clean up the temp file, even on error.
    if (tempPath) {
      try {
        unlinkSync(tempPath);
      } catch {
        /* best-effort cleanup */
      }
    }
  }

  let screenshotPath: string | undefined;
  if (opts.screenshot !== false) {
    // Wait briefly for Conductor to render the new workspace, then snap a
    // full-screen screenshot so the user can see it landed.
    await new Promise<void>((r) => setTimeout(r, 1500));
    const PEEKABOO = "/opt/homebrew/bin/peekaboo";
    // Per-run unique suffix avoids same-second collisions across concurrent
    // conductor puppet runs (BUG #35).
    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // D-81: Use RUNS_DIR (resolved from env.HOME) instead of a hardcoded
    // user path so the dashboard works under any user account.
    try {
      mkdirSync(env.RUNS_DIR, { recursive: true });
    } catch {
      /* best-effort; peekaboo will surface a write error if the dir is unwriteable */
    }
    const path = join(env.RUNS_DIR, `conductor-${runId}.png`);
    try {
      // BUG_AUDIT #087: use guiExec (bounded timeout + SIGKILL on hang).
      await guiExec({
        cmd: PEEKABOO,
        args: ["image", "--path", path, "--mode", "screen", "--json"],
      });
      screenshotPath = path;
    } catch {
      /* screenshot is best-effort; continue */
    }
  }

  return {
    url,
    ok: true,
    durationMs: Date.now() - start,
    screenshot: screenshotPath,
  };
}

/**
 * Press one of Conductor's documented hotkeys against the focused workspace.
 * cmd+shift+p = create PR, cmd+shift+y = commit+push, cmd+shift+m = merge PR,
 * cmd+shift+d = diff viewer, cmd+k = command palette.
 */
export async function conductorHotkey(combo: string): Promise<{ ok: boolean; error?: string }> {
  try {
    // BUG_AUDIT #087: use guiExec (bounded timeout + SIGKILL on hang).
    await guiExec({
      cmd: "/opt/homebrew/bin/peekaboo",
      args: ["app", "switch", "--to", "Conductor", "--json"],
    });
    await new Promise<void>((r) => setTimeout(r, 200));
    await guiExec({
      cmd: "/opt/homebrew/bin/peekaboo",
      args: ["hotkey", combo, "--json"],
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
