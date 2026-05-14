import { spawn } from "node:child_process";
import v8 from "node:v8";
import { parkSubsystems } from "@/server/boot";
import { toMB, currentUid } from "@/lib/utils";

export const REDUCE_MODES = ["gentle", "aggressive", "restart"] as const;
export type ReduceMode = (typeof REDUCE_MODES)[number];

interface MemSnapshot {
  rssMB: number;
  heapUsedMB: number;
  heapLimitMB: number;
  externalMB: number;
}

interface ReduceResult {
  ok: boolean;
  mode: ReduceMode;
  before: MemSnapshot;
  after: MemSnapshot;
  freedMB: number;
  actions: string[];
  hint?: string;
  willRestart?: boolean;
}

let subsystemsParked = false;

function snapshot(): MemSnapshot {
  const m = process.memoryUsage();
  const heap = v8.getHeapStatistics();
  return {
    rssMB: toMB(m.rss),
    heapUsedMB: toMB(m.heapUsed),
    heapLimitMB: toMB(heap.heap_size_limit),
    externalMB: toMB(m.external),
  };
}

function forceGC(actions: string[]): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === "function") {
    gc();
    actions.push("v8 GC forced");
  } else {
    actions.push("v8 GC unavailable (start node with --expose-gc to enable)");
  }
}

async function park(actions: string[]): Promise<void> {
  if (subsystemsParked) {
    actions.push("subsystems already parked");
    return;
  }
  // [D-1] parkSubsystems is async (it drains in-flight boot before tearing
  // down handles). Awaiting here ensures startWatcher/startScheduler from a
  // racing first boot have persisted their handles before we read them.
  for (const a of await parkSubsystems()) actions.push(a);
  subsystemsParked = true;
}

/** Strict allowlist for launchd labels: reverse-DNS style (alnum + . - _). */
export const LAUNCH_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function validateLaunchLabel(label: string): string {
  if (!LAUNCH_LABEL_RE.test(label)) {
    throw new Error(
      `unsafe launchd label: ${JSON.stringify(label)} (expected ${LAUNCH_LABEL_RE.source})`,
    );
  }
  return label;
}

export function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid port: ${port}`);
  }
  return port;
}

/** Detached watchdog that resurrects the dashboard if launchd's KeepAlive
 * doesn't (or isn't managing this process).
 *
 * Previously interpolated launchLabel into `/bin/sh -c <string>`
 * which is shell-injection-prone. Now passes validated args positionally
 * to a hardcoded stdin-piped script — no caller string is ever parsed by
 * the shell.
 *
 * Also fixes the prior broken control flow: the original used
 * `sleep && curl && exit 0 && launchctl ...` joined with `&&`, meaning
 * launchctl was unreachable on either branch (curl-fail short-circuited
 * the chain; curl-success exited before launchctl). The corrected logic:
 * if the health check fails, kickstart the launchd job. */
function spawnRestartWatchdog(port: number, label: string): void {
  const safePort = String(validatePort(port));
  const safeLabel = validateLaunchLabel(label);
  const uid = String(currentUid());
  // Hardcoded script body. $1=port, $2=label, $3=uid. No interpolation.
  const script = [
    "#!/bin/sh",
    "set -u",
    "sleep 8",
    'if curl -fsS --max-time 3 "http://127.0.0.1:${1}/api/health" >/dev/null 2>&1; then',
    "  exit 0",
    "fi",
    'launchctl kickstart -k "gui/${3}/${2}"',
  ].join("\n");
  const child = spawn("/bin/sh", ["-s", "--", safePort, safeLabel, uid], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  try {
    child.stdin?.write(script);
    child.stdin?.end();
  } catch {
    /* ignore — detached watchdog is best-effort */
  }
  child.unref();
}

/**
 * [BUG-D-87] Build the argv + prompt for the Claude Code recovery spawn.
 * Exported so tests can verify the permission scope without spawning a real
 * binary. Two invariants this helper enforces:
 *   1. permission mode is `default` (NEVER `bypassPermissions`)
 *   2. `--allowed-tools` is exactly `Bash(launchctl:*)` — Claude can run
 *      launchctl commands and nothing else (no curl, no Read, no Edit, ...)
 * Plus: `port` and `label` are validated to prevent any attacker-controlled
 * string ever reaching Claude's stdin (defense in depth).
 */
export function buildClaudeRestartInvocation(
  port: number,
  label: string,
  uid: number | string,
): { args: string[]; prompt: string } {
  const safePort = validatePort(port);
  const safeLabel = validateLaunchLabel(label);
  const safeUid = String(uid).replace(/[^0-9]/g, "");
  if (!safeUid) throw new Error("invalid uid for launchctl gui domain");
  const prompt = [
    `The OpenClaw dashboard at http://127.0.0.1:${safePort} just exited intentionally to free memory.`,
    `Wait 8 seconds, then run exactly this command and nothing else:`,
    `launchctl kickstart -k gui/${safeUid}/${safeLabel}`,
    `Then exit. Do not run any other commands.`,
  ].join(" ");
  const args = [
    "--print",
    "--permission-mode",
    "default",
    "--allowed-tools",
    "Bash(launchctl:*)",
  ];
  return { args, prompt };
}

/** Same idea, routed through Claude Code so the user's "queue claude code
 * to bring it back" pattern is honored. Detached so it survives our exit.
 *
 * [BUG-D-87] Previously launched Claude with `--permission-mode
 * bypassPermissions`, giving the recovery path unbounded blast radius if
 * Claude misinterpreted the prompt. Now we run with the default permission
 * mode and an explicit allowlist of `Bash(launchctl:*)` only — Claude
 * cannot do anything except invoke launchctl. The prompt is correspondingly
 * trimmed to a launchctl-only operation; the primary `spawnRestartWatchdog`
 * still does the curl health-check, and `launchctl kickstart -k` is
 * idempotent on an already-running job, so a redundant kick is harmless.
 */
function spawnClaudeCodeRestart(
  claudeBin: string,
  port: number,
  label: string,
): void {
  const { args, prompt } = buildClaudeRestartInvocation(
    port,
    label,
    currentUid(),
  );
  const child = spawn(claudeBin, args, {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  // BUG #003: spawn() emits an asynchronous `error` event when claudeBin is
  // missing or not executable. Without a listener Node treats it as
  // unhandled and crashes the dashboard process. The restart path is
  // best-effort — log and move on, never propagate.
  child.on("error", (err) => {
    console.warn(`[memory-control] claude restart spawn failed: ${err.message}`);
  });
  child.stdin?.on("error", (err) => {
    console.warn(`[memory-control] claude restart stdin error: ${err.message}`);
  });
  try {
    child.stdin?.write(prompt);
    child.stdin?.end();
  } catch {
    /* ignore */
  }
  child.unref();
}

export async function reduceMemory(
  mode: ReduceMode,
  opts: {
    port: number;
    launchLabel: string;
    claudeBin?: string;
    viaClaudeCode?: boolean;
  },
): Promise<ReduceResult> {
  const before = snapshot();
  const actions: string[] = [];

  if (mode === "gentle") {
    forceGC(actions);
  } else if (mode === "aggressive") {
    await park(actions);
    // GC after subsystems drop refs — no point GC'ing first while watcher
    // descriptors and prepared statements are still pinned.
    forceGC(actions);
  }

  if (mode === "restart") {
    await park(actions);
    spawnRestartWatchdog(opts.port, opts.launchLabel);
    actions.push(
      `detached watchdog scheduled (T+8s health-check, fallback launchctl kickstart gui/$UID/${opts.launchLabel})`,
    );
    if (opts.viaClaudeCode && opts.claudeBin) {
      spawnClaudeCodeRestart(opts.claudeBin, opts.port, opts.launchLabel);
      actions.push("queued Claude Code as secondary restarter");
    }
    setTimeout(() => process.exit(0), 250).unref();
    return {
      ok: true,
      mode,
      before,
      after: snapshot(),
      freedMB: 0,
      actions,
      willRestart: true,
      hint: "Process will exit in ~250ms. launchd KeepAlive will revive us; the watchdog is the safety net.",
    };
  }

  const after = snapshot();
  const freedMB = Math.round((before.rssMB - after.rssMB) * 10) / 10;
  return {
    ok: true,
    mode,
    before,
    after,
    freedMB,
    actions,
    hint:
      mode === "aggressive"
        ? "Subsystems are parked until next process restart. Live JSONL events are no longer being captured; gbrain sweep + flow scheduler are off."
        : undefined,
  };
}

export function memoryStatus(): MemSnapshot & {
  uptimeSec: number;
  pid: number;
  subsystemsParked: boolean;
} {
  return {
    ...snapshot(),
    uptimeSec: Math.round(process.uptime()),
    pid: process.pid,
    subsystemsParked,
  };
}
