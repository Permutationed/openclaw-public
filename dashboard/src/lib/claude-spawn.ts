import { spawn } from "node:child_process";
import { env } from "@/lib/env";

export interface ClaudeStreamChunk {
  type: "stdout" | "stderr" | "exit";
  data: string;
}

/**
 * Permission policy applied to the spawned Claude run.
 * - "bypass": pass `--permission-mode bypassPermissions` (full tool access).
 * - "default": omit `--permission-mode`, so Claude uses its default policy.
 * - "plan": pass `--permission-mode plan` (read-only planning mode).
 *
 * D-76: Historically every spawn used "bypass" unconditionally, collapsing
 * the trust boundary. Callers must now opt in. The env var
 * `CLAUDE_DEFAULT_PERMISSION_MODE` overrides the default for callers that
 * don't pass `permissionMode` (default: "bypass" for backward compatibility,
 * but operators can lock it down to "default" or "plan").
 */
export type ClaudePermissionMode = "bypass" | "default" | "plan";

export interface ClaudeOptions {
  cwd?: string;
  /** Time budget; kills the subprocess if exceeded. */
  timeoutMs?: number;
  /** BUG-A3-14: AbortSignal honored by both runClaude and runClaudeOnce.
   * Aborts SIGTERM the subprocess (and SIGKILL after a 5s grace). */
  signal?: AbortSignal;
  /** Per-call permission policy; see ClaudePermissionMode. */
  permissionMode?: ClaudePermissionMode;
}

function resolvePermissionMode(opt: ClaudePermissionMode | undefined): ClaudePermissionMode {
  if (opt) return opt;
  const envMode = (process.env.CLAUDE_DEFAULT_PERMISSION_MODE ?? "").toLowerCase();
  if (envMode === "default" || envMode === "plan" || envMode === "bypass") {
    return envMode as ClaudePermissionMode;
  }
  return "bypass";
}

function permissionFlags(mode: ClaudePermissionMode): string[] {
  switch (mode) {
    case "default":
      return [];
    case "plan":
      return ["--permission-mode", "plan"];
    case "bypass":
    default:
      return ["--permission-mode", "bypassPermissions"];
  }
}

export interface ClaudeRunResult {
  output: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
}

/**
 * Stream Claude Code CLI output. Yields stdout/stderr chunks and one final
 * `exit` chunk whose data is the numeric exit code as a string.
 */
export async function* runClaude(
  prompt: string,
  opts: ClaudeOptions = {},
): AsyncGenerator<ClaudeStreamChunk> {
  const mode = resolvePermissionMode(opts.permissionMode);
  const child = spawn(
    env.CLAUDE_BIN,
    [
      "--print",
      ...permissionFlags(mode),
      "--output-format",
      "json",
    ],
    {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  // wire the optional AbortSignal so a client disconnect
  // actually terminates the spawned Claude run. SIGTERM first, then
  // SIGKILL after a 5s grace.
  let abortKillTimer: ReturnType<typeof setTimeout> | null = null;
  const onAbort = () => {
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
    abortKillTimer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, 5_000);
  };
  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener("abort", onAbort);
  }
  child.on("close", () => {
    if (abortKillTimer) clearTimeout(abortKillTimer);
    if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
  });

  // Write prompt to stdin and close it so claude knows we're done. Guard
  // against EPIPE / spawn-failure: when the binary is missing or refuses
  // input, the stdin pipe emits an unhandled 'error' event that crashes the
  // dashboard process. Attach a no-op listener and use try/catch.
  // D-75: also skip the stdin write entirely if the signal already aborted
  // between spawn() and here, so we don't queue a write into a process that
  // is being terminated.
  if (child.stdin && !opts.signal?.aborted) {
    child.stdin.on("error", () => {
      /* swallow — child.on('error') will surface the real failure */
    });
    try {
      child.stdin.write(prompt);
      child.stdin.end();
    } catch {
      /* spawn already failed; child.on('error') will fire */
    }
  } else if (child.stdin) {
    // Still attach the error swallow so the eventual close doesn't crash.
    child.stdin.on("error", () => {});
    try { child.stdin.end(); } catch { /* ignore */ }
  }

  type Event =
    | { kind: "stdout"; data: string }
    | { kind: "stderr"; data: string }
    | { kind: "exit"; code: number };

  const queue: Event[] = [];
  let resolveWaiter: (() => void) | null = null;
  let done = false;
  let timedOut = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const push = (e: Event) => {
    queue.push(e);
    if (resolveWaiter) {
      const r = resolveWaiter;
      resolveWaiter = null;
      r();
    }
  };

  const clearTimers = () => {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (killTimer) clearTimeout(killTimer);
  };

  const timeoutMs = opts.timeoutMs ?? 2 * 60 * 1000;
  if (timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      push({
        kind: "stderr",
        data: `\n[timeout] claude exceeded ${timeoutMs}ms; terminating subprocess`,
      });
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, 5_000);
    }, timeoutMs);
  }

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) =>
    push({ kind: "stdout", data: chunk }),
  );
  child.stderr.on("data", (chunk: string) =>
    push({ kind: "stderr", data: chunk }),
  );
  child.on("close", (code) => {
    clearTimers();
    push({ kind: "exit", code: timedOut ? 124 : code ?? 0 });
    done = true;
    if (resolveWaiter) {
      const r = resolveWaiter;
      resolveWaiter = null;
      r();
    }
  });
  child.on("error", (err) => {
    clearTimers();
    push({ kind: "stderr", data: String(err?.message ?? err) });
    push({ kind: "exit", code: 1 });
    done = true;
    if (resolveWaiter) {
      const r = resolveWaiter;
      resolveWaiter = null;
      r();
    }
  });

  while (true) {
    if (queue.length === 0) {
      if (done) return;
      await new Promise<void>((res) => {
        resolveWaiter = res;
      });
      continue;
    }
    const ev = queue.shift()!;
    if (ev.kind === "exit") {
      yield { type: "exit", data: String(ev.code) };
      return;
    }
    yield { type: ev.kind, data: ev.data };
  }
}

// Cap accumulated stdout/stderr per spawn so a runaway Claude session
// (verbose multi-step output, log spam) can't grow process memory without
// bound. Keeps both head and tail so callers see the start of the work and
// the final answer; middle chunks get a "(... N bytes elided ...)" marker.
const SPAWN_OUTPUT_CAP = 8 * 1024 * 1024;
const SPAWN_OUTPUT_TAIL = 256 * 1024;
const SPAWN_HEAD_SIZE = SPAWN_OUTPUT_CAP - SPAWN_OUTPUT_TAIL;

/**
 * Bounded byte-stream accumulator. After the cap is reached, head stays
 * frozen at the first SPAWN_HEAD_SIZE bytes and only the tail rolls — no
 * O(n²) re-slicing of the head, and no nested "[... elided ...]" markers
 * that the previous flat-string implementation produced once `buf` exceeded
 * the cap.
 */
class BoundedOutput {
  private head = "";
  private tail = "";
  private totalSeen = 0;

  append(chunk: string): void {
    this.totalSeen += chunk.length;
    if (this.head.length < SPAWN_HEAD_SIZE) {
      const room = SPAWN_HEAD_SIZE - this.head.length;
      if (chunk.length <= room) {
        this.head += chunk;
        return;
      }
      this.head += chunk.slice(0, room);
      const overflow = chunk.slice(room);
      this.tail = (this.tail + overflow).slice(-SPAWN_OUTPUT_TAIL);
      return;
    }
    this.tail = (this.tail + chunk).slice(-SPAWN_OUTPUT_TAIL);
  }

  toString(): string {
    const elided = this.totalSeen - this.head.length - this.tail.length;
    if (elided <= 0) return this.head + this.tail;
    return `${this.head}\n[... ${elided} bytes elided to cap memory at ${SPAWN_OUTPUT_CAP} ...]\n${this.tail}`;
  }
}

/**
 * Run Claude once and collect stdout into a single string.
 */
export async function runClaudeOnce(
  prompt: string,
  opts: ClaudeOptions = {},
): Promise<ClaudeRunResult> {
  const start = Date.now();
  const output = new BoundedOutput();
  const stderr = new BoundedOutput();
  let exitCode = 0;
  let timedOut = false;
  try {
    for await (const chunk of runClaude(prompt, opts)) {
      if (chunk.type === "stdout") output.append(chunk.data);
      else if (chunk.type === "stderr") stderr.append(chunk.data);
      else if (chunk.type === "exit") {
        exitCode = Number(chunk.data) || 0;
        const stderrText = stderr.toString();
        timedOut = exitCode === 124 && stderrText.includes("[timeout]");
      }
    }
  } catch (err) {
    stderr.append(`\n[spawn error] ${(err as Error).message}`);
    exitCode = exitCode || 1;
  }
  return {
    output: output.toString(),
    stderr: stderr.toString(),
    exitCode,
    durationMs: Date.now() - start,
    timedOut,
  };
}
