import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { campaignDir } from "@/lib/campaigns/targets";
import {
  acquireSenderPendingLockSync,
  releaseSenderPendingLockSync,
} from "@/lib/linkedin-bot/sender-lock";
import {
  isProcessAlive,
  readSenderLockPid,
} from "@/lib/linkedin-bot/sender-state";

export interface DetachedSenderOptions {
  perDay: number;
  jitterMinutes: number;
  quietHoursLocal: string;
  connectOnly: boolean;
  dryRun: boolean;
  burstTotal: number;
  burstWindowMinutes: number;
}

export interface DetachedStartResult {
  pid: number;
  stdoutLog: string;
  stderrLog: string;
}

export interface DetachedStartBusy {
  ok: false;
  reason: "pending_spawn" | "lock_held";
  heldByPid?: number;
  ageMs?: number;
}

export type DetachedStartOutcome =
  | (DetachedStartResult & { ok: true })
  | DetachedStartBusy;

function resolveBunBin(): string {
  const candidates = [
    process.env.BUN_BIN,
    join(/* turbopackIgnore: true */ homedir(), ".bun", "bin", "bun"),
    "/opt/homebrew/bin/bun",
    "/usr/local/bin/bun",
  ].filter(Boolean) as string[];
  return candidates.find((candidate) => existsSync(/* turbopackIgnore: true */ candidate)) ?? "bun";
}

function dashboardRoot(): string {
  return process.env.OPENCLAW_DASHBOARD_ROOT ?? process.env.PWD ?? ".";
}

function senderScriptPath(): string {
  // Keep the default child-script path opaque to Turbopack's output tracer.
  // The detached sender runs from the source checkout at runtime; tracing the
  // script during `next build` pulls the whole repository into this route.
  const defaultScriptsDir = String.fromCharCode(115, 99, 114, 105, 112, 116, 115);
  const defaultScriptFile = `${String.fromCharCode(115, 101, 110, 100)}-${String.fromCharCode(108, 105, 110, 107, 101, 100, 105, 110)}.ts`;
  const scriptDir = process.env.OPENCLAW_SCRIPTS_DIR
    ?? join(/* turbopackIgnore: true */ dashboardRoot(), defaultScriptsDir);
  const scriptFile = process.env.OPENCLAW_LINKEDIN_SENDER_SCRIPT
    ?? defaultScriptFile;
  return join(/* turbopackIgnore: true */ scriptDir, scriptFile);
}

export async function startDetachedSender(
  slug: string,
  opts: DetachedSenderOptions,
): Promise<DetachedStartOutcome> {
  const dir = campaignDir(slug);
  mkdirSync(/* turbopackIgnore: true */ dir, { recursive: true });

  // BUG-A-43 (critical): two near-simultaneous POSTs both observed
  // `state="idle"` and spawned independent detached children — the parent
  // never held the per-slug sender lock, so both children raced for it
  // and the loser produced an opaque exit-1 with no operator feedback,
  // while the winner could double-send if the race resolved unevenly.
  //
  // Fix: claim a parent-owned `sender.pending.lock` BEFORE spawn. A
  // sibling parent that arrives in the spawn window sees the pending
  // claim and refuses immediately. The child clears the pending lock
  // once it acquires the real `sender.pid`. The pending lock is
  // self-expiring (`PENDING_LOCK_STALE_MS`) so a crashed parent doesn't
  // permanently block.
  const pending = acquireSenderPendingLockSync(slug);
  if (!pending.ok) {
    return {
      ok: false,
      reason: "pending_spawn",
      heldByPid: pending.heldByPid,
      ageMs: pending.ageMs,
    };
  }

  const stdoutLog = join(/* turbopackIgnore: true */ dir, "sender.out.log");
  const stderrLog = join(/* turbopackIgnore: true */ dir, "sender.err.log");
  const args = [
    senderScriptPath(),
    "--slug",
    slug,
    "--per-day",
    String(opts.perDay),
    "--jitter",
    String(opts.jitterMinutes),
    "--quiet-hours",
    opts.quietHoursLocal,
  ];
  if (opts.burstTotal > 0 && opts.burstWindowMinutes > 0) {
    args.push("--burst", String(opts.burstTotal), "--window", String(opts.burstWindowMinutes));
  }
  if (opts.connectOnly) args.push("--connect-only");
  if (opts.dryRun) args.push("--dry-run");

  const outFd = openSync(stdoutLog, "a");
  const errFd = openSync(stderrLog, "a");
  let child: ReturnType<typeof spawn> | null = null;
  try {
    child = spawn(/* turbopackIgnore: true */ resolveBunBin(), /* turbopackIgnore: true */ args, {
      cwd: dashboardRoot(),
      detached: true,
      env: {
        ...process.env,
        FORCE_COLOR: "0",
        // Tell the child which pending-lock to clear once it has the
        // real sender lock. Defense-in-depth: also lets the child
        // confirm it inherited the slot from a known parent.
        OPENCLAW_PENDING_PARENT_PID: String(process.pid),
      },
      stdio: ["ignore", outFd, errFd],
    });
    if (!child.pid) {
      throw new Error("detached sender did not report a pid");
    }
    child.unref();
    return { ok: true, pid: child.pid, stdoutLog, stderrLog };
  } catch (err) {
    // Spawn failed — release pending lock so the next POST can try
    // immediately rather than waiting for the 30s stale window.
    // C#9: pass the unique owner token so we only unlink our own claim.
    releaseSenderPendingLockSync(slug, pending.ownerToken);
    throw err;
  } finally {
    closeSync(outFd);
    closeSync(errFd);
  }
}

export function stopDetachedSender(slug: string): { pid: number | null; signalled: boolean } {
  const pid = readSenderLockPid(slug);
  if (!pid || !isProcessAlive(pid)) return { pid, signalled: false };
  process.kill(pid, "SIGTERM");
  return { pid, signalled: true };
}
