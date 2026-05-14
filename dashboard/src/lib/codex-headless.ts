import { env } from "@/lib/env";
import { spawnWithStdinBody } from "@/lib/spawn-safe";

export interface CodexExecResult {
  output: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  parsedJson?: unknown;
}

// macOS ARG_MAX is 1 MiB at the kernel boundary, but in practice argv + envp
// must fit in ARG_MAX. Conservative cap at 96 KiB leaves room for env, the
// rest of the argv, and shell wrapping. Prompts larger than this are
// rejected up front with a clear error rather than failing inside execFile
// with the cryptic "spawn E2BIG" (BUG #38).
const MAX_PROMPT_CHARS = 96 * 1024;

/**
 * Run the headless `codex` CLI. Distinct from puppet_codex (which drives the
 * Codex.app GUI). Used for self-check regression sweeps and any tasks where
 * we want Codex's reasoning without Computer-Use overhead.
 */
export async function runCodexExec(opts: {
  prompt: string;
  cwd?: string;
  timeoutMs?: number;
  model?: string;
  json?: boolean;
  signal?: AbortSignal;
}): Promise<CodexExecResult> {
  const watcherCallId = `codex-exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const { startWatching } = await import("@/lib/permission-watcher");
    startWatching(watcherCallId, "runCodexExec");
  } catch {
    /* watcher wiring failure must not break codex */
  }
  try {
    return await runCodexExecInner(opts);
  } finally {
    try {
      const { stopWatching } = await import("@/lib/permission-watcher");
      stopWatching(watcherCallId);
    } catch {
      /* ignore */
    }
  }
}

async function runCodexExecInner(opts: {
  prompt: string;
  cwd?: string;
  timeoutMs?: number;
  model?: string;
  json?: boolean;
  signal?: AbortSignal;
}): Promise<CodexExecResult> {
  const start = Date.now();
  if (typeof opts.prompt !== "string") {
    return {
      output: "",
      stderr: "prompt required",
      exitCode: 1,
      durationMs: Date.now() - start,
    };
  }
  if (opts.prompt.length > MAX_PROMPT_CHARS) {
    return {
      output: "",
      stderr:
        `codex prompt too large (${opts.prompt.length} > ${MAX_PROMPT_CHARS} chars). ` +
        `Trim the prompt or write it to a file Codex can read.`,
      exitCode: 1,
      durationMs: Date.now() - start,
    };
  }

  // BUG_AUDIT #035: Pass prompt via stdin ("-") instead of as a CLI argument.
  // This prevents the prompt (which may contain secrets) from being visible in
  // `ps`/`/proc/<pid>/cmdline`. `codex exec -- -` tells the codex CLI to read
  // the prompt from stdin.
  const args = ["exec"];
  if (opts.json) args.push("--output-format", "json");
  if (opts.model) args.push("--model", opts.model);
  args.push("--", "-");

  const result = await spawnWithStdinBody(env.CODEX_BIN, args, opts.prompt, {
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs ?? 5 * 60_000,
    signal: opts.signal,
  });

  const { stdout, stderr, code } = result;

  // Treat null exit code (process killed, e.g. timeout SIGKILL) as timeout.
  if (code === null) {
    return {
      output: stdout,
      stderr: stderr || "codex exec timed out (process killed)",
      exitCode: 1,
      durationMs: Date.now() - start,
    };
  }

  if (code !== 0) {
    return {
      output: stdout,
      stderr: stderr || `codex exec exited with code ${code}`,
      exitCode: code,
      durationMs: Date.now() - start,
    };
  }

  let parsedJson: unknown;
  if (opts.json) {
    try {
      parsedJson = JSON.parse(stdout);
    } catch {
      const m = stdout.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
      if (m) {
        try {
          parsedJson = JSON.parse(m[0]);
        } catch {
          /* leave undefined */
        }
      }
    }
  }

  return {
    output: stdout,
    stderr,
    exitCode: 0,
    durationMs: Date.now() - start,
    parsedJson,
  };
}
