import { spawn } from "node:child_process";
import { env } from "@/lib/env";

type SpawnFn = typeof spawn;

export interface HyperCallOptions {
  /** @internal — for tests only */
  _spawn?: SpawnFn;
  /** @internal — for tests only; default 60_000 */
  _timeoutMs?: number;
}

export async function hyperAsk(
  question: string,
  opts: HyperCallOptions = {},
): Promise<string> {
  return runClaudeOnce(
    `Use mcp__hyper__ask to answer: ${question}\nReturn only the answer text.`,
    opts._spawn,
    opts._timeoutMs,
  );
}

export async function hyperCorrect(
  memoryRef: string,
  newValue: string,
  reason: string,
  opts: HyperCallOptions = {},
): Promise<{ ok: boolean }> {
  const out = await runClaudeOnce(
    `Use mcp__hyper__correct to update '${memoryRef}' with: ${newValue}\nReason: ${reason}\nReturn 'OK' on success.`,
    opts._spawn,
    opts._timeoutMs,
  );
  return { ok: out.trim().includes("OK") };
}

export async function hyperListOpenQuestions(
  opts: HyperCallOptions = {},
): Promise<string[]> {
  const out = await runClaudeOnce(
    `Use mcp__hyper__ask to list all open questions in your memory.\nReturn one question per line, no preamble or commentary.`,
    opts._spawn,
    opts._timeoutMs,
  );
  return out.split("\n").filter(Boolean);
}

/**
 * [D#15] Grace window between SIGTERM and SIGKILL. A Claude subprocess that
 * ignores SIGTERM gets escalated after this many ms. Production: 2_000.
 */
const SIGKILL_GRACE_MS = 2_000;

function runClaudeOnce(
  prompt: string,
  spawnImpl?: SpawnFn,
  timeoutMs = 60_000,
): Promise<string> {
  const spawnFn = spawnImpl ?? spawn;
  return new Promise((resolve, reject) => {
    const proc = spawnFn(env.CLAUDE_BIN, ["-p", prompt], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    /** True once `close` fires (or `error`); blocks the SIGKILL escalation. */
    let processClosed = false;
    let killTimer: NodeJS.Timeout | null = null;

    const onStdout = (d: Buffer | string) => { stdout += d.toString(); };
    const onStderr = (d: Buffer | string) => { stderr += d.toString(); };

    const removeStreamListeners = () => {
      proc.stdout?.removeListener("data", onStdout);
      proc.stderr?.removeListener("data", onStderr);
    };

    // [D#15] On timeout: send SIGTERM, reject the caller, then escalate to
    // SIGKILL after the grace window if `close` hasn't fired.
    //
    // The previous implementation removed listeners and called proc.kill
    // ONCE; a Claude subprocess that ignored SIGTERM kept running while the
    // caller already considered it failed (CPU/RAM leak; wedged child slot).
    //
    // We track escalation against `processClosed`, NOT `settled` — `settled`
    // flips immediately when we reject the caller, but the OS-level child
    // may still be running.
    const watchdog = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill("SIGTERM"); } catch { /* ignore */ }
      killTimer = setTimeout(() => {
        if (processClosed) return;
        try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      }, SIGKILL_GRACE_MS);
      // Reject the caller now — they don't have to wait for the OS-level
      // exit. Stream listeners are detached so accumulated stdout from a
      // slow shutdown doesn't leak memory.
      removeStreamListeners();
      reject(new Error(`claude timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const finish = (code: number | null) => {
      processClosed = true;
      clearTimeout(watchdog);
      if (killTimer) clearTimeout(killTimer);
      if (settled) {
        // Caller already rejected at timeout. Just clean up any remaining
        // listeners (idempotent).
        removeStreamListeners();
        return;
      }
      settled = true;
      removeStreamListeners();
      if (code === 0) {
        resolve(stdout);
      } else {
        const tail = stderr.slice(-200).trim();
        reject(new Error(`claude exited ${code}${tail ? `: ${tail}` : ""}`));
      }
    };

    proc.stdout?.on("data", onStdout);
    proc.stderr?.on("data", onStderr);
    proc.once("close", finish);
    proc.once("error", (err) => {
      processClosed = true;
      clearTimeout(watchdog);
      if (killTimer) clearTimeout(killTimer);
      if (settled) return;
      settled = true;
      removeStreamListeners();
      reject(err);
    });
  });
}
