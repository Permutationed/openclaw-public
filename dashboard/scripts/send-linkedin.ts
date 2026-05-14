#!/usr/bin/env bun
/**
 * Long-running LinkedIn drip runner. Reads the same campaign filesystem the
 * dashboard writes to, throttles X per Y, respects cooldown + login gates,
 * and notifies Telegram on human-needed events.
 *
 * Usage:
 *   bun scripts/send-linkedin.ts --slug q2-yc-founders [options]
 *
 * Options:
 *   --slug <name>          Campaign slug (required)
 *   --per-day <n>          Sends per 24h (drip mode). Default 20.
 *   --jitter <minutes>     ± minutes around the base interval. Default 20.
 *   --quiet-hours <H-H>    Local time window to skip. Default "22-7".
 *   --dry-run              Don't actually click; record dry-run attempts.
 *   --once                 Send one (or skip) then exit. Useful for cron.
 *   --force                Bypass cooldown + login gates (use with care).
 *   --connect-only         Send connection requests with no note, even if CSV has one.
 *   --burst <n>            Window mode: target N invites per window.
 *   --window <minutes>     Randomize sends across this many minutes.
 *
 * Lock file: $CAMPAIGNS_DIR/{slug}/sender.pid
 *   Refuses to start a second instance.
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { evaluateCooldown } from "../src/lib/linkedin-bot/cooldown";
import { refreshLoginStatus } from "../src/lib/linkedin-bot/login";
// BUG-A-14 / A-36 (high): unify on the runner's loadSentSet semantics so
// CLI and dashboard agree that dry-run rows BURN the target (the runner
// test pins this invariant as "must include dry-run rows so they aren't
// re-targeted on a real run after restart"). Previously the CLI script
// shipped its own local loadSentSet that excluded dry-runs by default,
// so a CLI dry-run pass left every row eligible for a subsequent CLI
// real run — operator switching between CLI and dashboard saw two
// different behaviors for the same campaign.
import { loadSentSet } from "../src/lib/linkedin-bot/runner";
import { closeContext } from "../src/lib/linkedin-bot/playwright-driver";
import { runLinkedInConnectPw } from "../src/lib/linkedin-bot/connect-pw";
import { recordPendingInvite } from "../src/lib/linkedin-bot/acceptance";
import { notify } from "../src/lib/linkedin-bot/notify";
import { computeBurstDelayMs, type SentEntry } from "../src/lib/linkedin-bot/runner";
import {
  writeSenderStatus,
  type SenderStatusSnapshot,
} from "../src/lib/linkedin-bot/sender-state";
import { readTargets, type TargetRow } from "../src/lib/campaigns/targets";
import { slugify } from "../src/lib/utils";

type PaceMode = "drip" | "burst";

interface CliArgs {
  slug: string;
  perDay: number;
  jitterMinutes: number;
  quietHoursLocal: string;
  dryRun: boolean;
  once: boolean;
  force: boolean;
  connectOnly: boolean;
  paceMode: PaceMode;
  burstTotal: number;
  burstWindowMinutes: number;
}

function parseArgs(): CliArgs {
  const a = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const i = a.indexOf(flag);
    if (i < 0 || i === a.length - 1) return undefined;
    return a[i + 1];
  };
  const has = (flag: string): boolean => a.includes(flag);

  const rawSlug = get("--slug");
  if (!rawSlug) {
    console.error("missing --slug");
    process.exit(2);
  }
  const slug = slugify(rawSlug);
  if (!slug) {
    console.error(`invalid --slug "${rawSlug}" (must be lowercase alphanumeric/-/_, no traversal)`);
    process.exit(2);
  }

  // Reject NaN explicitly so an operator who fat-fingered `--burst foo`
  // is told instead of silently falling back to drip mode.
  const burstRaw = get("--burst");
  const burstTotal = burstRaw === undefined
    ? 0
    : requireFinite("--burst", burstRaw, 0);
  const windowRaw = get("--window");
  const burstWindowMinutes = windowRaw === undefined
    ? 0
    : requireFinite("--window", windowRaw, 0);
  const paceMode: PaceMode =
    burstTotal > 0 && burstWindowMinutes > 0 ? "burst" : "drip";

  const perDayRaw = get("--per-day");
  const equivalentBurstPerDay = paceMode === "burst"
    ? Math.ceil((burstTotal * 24 * 60) / burstWindowMinutes)
    : 20;
  const perDay = perDayRaw === undefined
    ? equivalentBurstPerDay
    : requireFinite("--per-day", perDayRaw, 1);
  const jitterRaw = get("--jitter");
  const jitterMinutes = jitterRaw === undefined
    ? 20
    : requireFinite("--jitter", jitterRaw, 0);

  const quietHoursLocal = get("--quiet-hours") ?? "22-7";
  const quietHoursMatch = quietHoursLocal.match(/^(\d{1,2})-(\d{1,2})$/);
  if (!quietHoursMatch) {
    console.error(`invalid --quiet-hours "${quietHoursLocal}" (expected "H-H" e.g. "22-7")`);
    process.exit(2);
  }

  return {
    slug,
    perDay,
    jitterMinutes,
    quietHoursLocal,
    dryRun: has("--dry-run"),
    once: has("--once"),
    force: has("--force"),
    connectOnly: has("--connect-only"),
    paceMode,
    burstTotal,
    burstWindowMinutes,
  };
}

/**
 * Parse a CLI numeric flag and reject NaN/Infinity with a clear message and
 * exit-code 2 (Unix convention for "usage error"). Without this, `Number()`
 * silently emits NaN and can turn `--burst foo` into a default drip with no
 * warning to the operator.
 */
function requireFinite(flag: string, raw: string, min: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    console.error(`invalid ${flag} "${raw}" (must be a finite number)`);
    process.exit(2);
  }
  return Math.max(min, Math.round(n));
}

const HOME = process.env.HOME ?? homedir();
const CAMPAIGNS_DIR = process.env.CAMPAIGNS_DIR ?? join(HOME, "Documents", "openclaw-runs", "campaigns");

function campaignDir(slug: string): string {
  return join(CAMPAIGNS_DIR, slug);
}

// Lock helpers come from the shared sender-lock module so script + dashboard
// share the same atomic O_EXCL acquire/release with ownership-checked deletion.
const senderLock = require("../src/lib/linkedin-bot/sender-lock") as typeof import("../src/lib/linkedin-bot/sender-lock");

function acquireLock(slug: string): boolean {
  return senderLock.acquireSenderLockSync(slug).ok;
}

function releaseLock(slug: string): void {
  senderLock.releaseSenderLockSync(slug);
}

/**
 * BUG-A-43 (critical): clear the parent-owned pending-start lock once we
 * have successfully acquired the real `sender.pid` lock. The dashboard
 * route writes `sender.pending.lock` BEFORE calling spawn() so a sibling
 * parent (concurrent POST) sees the pending claim and refuses; once we're
 * holding the real lock the pending marker is stale, and leaving it would
 * force the next legitimate start to wait `PENDING_LOCK_STALE_MS` for the
 * stale-steal path. The lock file carries a pid + epoch; clearing it
 * here is best-effort (we don't fail the run if the unlink races).
 */
function clearPendingLockFromParent(slug: string): void {
  try {
    const pendingFile = senderLock.senderPendingLockFile(slug);
    const { unlinkSync, existsSync, readFileSync } = require("node:fs") as typeof import("node:fs");
    if (!existsSync(pendingFile)) return;
    const raw = readFileSync(pendingFile, "utf8").trim();
    const parentPid = Number(raw.split(/\s+/)[0] ?? "");
    const expectedPid = Number(process.env.OPENCLAW_PENDING_PARENT_PID ?? "");
    // Only clear when the file's pid matches the parent that spawned us
    // (or when we don't have an expectation, e.g. CLI-launched). Avoids a
    // child unlinking a sibling parent's pending claim if env got stripped.
    if (Number.isFinite(parentPid) && parentPid > 0) {
      if (Number.isFinite(expectedPid) && expectedPid > 0 && parentPid !== expectedPid) {
        return;
      }
      unlinkSync(pendingFile);
    }
  } catch {
    /* best-effort */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function withTimeout<T>(
  promise: Promise<T>,
  label: string,
  ms: number,
): Promise<T | null> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          console.error(`[cleanup] ${label} timed out after ${ms}ms; exiting anyway`);
          resolve(null);
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isTerminalTargetStatus(row: TargetRow): boolean {
  const status = (row.extra.status ?? "").trim().toLowerCase();
  return (
    status === "sent" ||
    status === "success" ||
    status === "attempted" ||
    status === "error" ||
    status.startsWith("blocked")
  );
}

function computeDelayMs(args: CliArgs): number {
  if (args.paceMode === "burst" && args.burstTotal > 0 && args.burstWindowMinutes > 0) {
    return computeBurstDelayMs(args.burstTotal, args.burstWindowMinutes);
  }
  const baseMin = (24 * 60) / Math.max(1, args.perDay);
  const jitter = (Math.random() * 2 - 1) * args.jitterMinutes;
  return Math.max(60_000, Math.round((baseMin + jitter) * 60_000));
}

function msUntilQuietHoursEnd(spec: string): number {
  const m = spec.match(/^(\d{1,2})-(\d{1,2})$/);
  if (!m) return 0;
  const start = Number(m[1]);
  const end = Number(m[2]);
  // start===end means ALWAYS quiet (operator intent: `--quiet-hours 12-12` for testing). Sleep 30min per tick.
  if (start === end) return 30 * 60_000;
  const now = new Date();
  const hour = now.getHours();
  const inQuiet =
    start < end
      ? hour >= start && hour < end
      : hour >= start || hour < end;
  if (!inQuiet) return 0;
  const target = new Date(now);
  target.setMinutes(0, 0, 0);
  if (start < end) {
    target.setHours(end);
  } else {
    if (hour >= start) target.setDate(target.getDate() + 1);
    target.setHours(end);
  }
  return Math.max(0, target.getTime() - now.getTime());
}

// loadSentSet now imported from ../src/lib/linkedin-bot/runner (see top of
// file for rationale — A-14 / A-36 unification).

async function appendSent(slug: string, entry: object): Promise<void> {
  const file = join(campaignDir(slug), "sent.log");
  await fs.appendFile(file, JSON.stringify(entry) + "\n", "utf8");
}

async function updateTargetRow(
  slug: string,
  url: string,
  result: { ok: boolean; note: string; endedAt: string },
  dryRun: boolean,
): Promise<void> {
  // previously read+write outside of any lock so a dashboard
  // upload or another status mutation between read and write was silently
  // overwritten. Use the existing mutateTargets helper which holds the
  // file lock across read-modify-write.
  const { mutateTargets } = require("../src/lib/campaigns/targets") as typeof import("../src/lib/campaigns/targets");
  await mutateTargets(slug, (current) => {
    const headers = [...current.headers];
    if (!headers.includes("status")) headers.push("status");
    if (!headers.includes("last_attempt")) headers.push("last_attempt");
    if (!headers.includes("last_error")) headers.push("last_error");
    let touched = false;
    const rows = current.rows.map((r) => {
      if (r.profile_url.trim() !== url) return r;
      touched = true;
      return {
        ...r,
        extra: {
          ...r.extra,
          status: dryRun ? "dry-run" : result.ok ? "sent" : "error",
          last_attempt: result.endedAt,
          last_error: result.ok ? "" : result.note,
        },
      };
    });
    if (!touched) return null;
    return { headers, rows };
  });
}

type TickResult = {
  done: boolean;
  cooldown?: boolean;
  waitMs?: number;
  cooldownUntil?: string | null;
  cooldownReason?: string | null;
  lastResult?: SentEntry;
  lastError?: string | null;
};

async function tick(args: CliArgs): Promise<TickResult> {
  // Gate: cooldown.
  if (!args.force) {
    const cd = await evaluateCooldown();
    if (cd.active && cd.until) {
      console.log(`[gate] cooldown active until ${cd.until} (${cd.reason}). stopping.`);
      return {
        done: true,
        cooldown: true,
        cooldownUntil: cd.until,
        cooldownReason: cd.reason,
        lastError:
          cd.reason === "weekly_invite_limit"
            ? "LinkedIn limit has been reached"
            : `LinkedIn cooldown active: ${cd.reason ?? "unknown"}`,
      };
    }
  }

  // Gate: login.
  if (!args.force) {
    const login = await refreshLoginStatus();
    if (!login.loggedIn) {
      await notify({
        kind: "login_required",
        title: "LinkedIn login required (CLI drip)",
        body: `CLI drip "${args.slug}" paused — sign in at /linkedin to resume.`,
      });
      console.log("[gate] not logged in; exiting. sign in at /linkedin then re-run.");
      return { done: true, lastError: "not logged in" };
    }
  }

  // Gate: quiet hours.
  const qh = msUntilQuietHoursEnd(args.quietHoursLocal);
  if (qh > 0) {
    const wait = Math.min(qh, 30 * 60_000);
    console.log(`[gate] quiet hours; sleeping ~${Math.round(qh / 60_000)}m`);
    return { done: false, waitMs: wait };
  }

  // Pick next target.
  const targets = await readTargets(args.slug);
  const sentSet = await loadSentSet(args.slug);
  const candidate: TargetRow | undefined = targets.rows.find(
    (r) => r.profile_url.trim() && !sentSet.has(r.profile_url.trim()) && !isTerminalTargetStatus(r),
  );
  if (!candidate) {
    console.log("[done] no remaining targets");
    await notify({
      kind: "campaign_done",
      title: `CLI drip "${args.slug}" complete`,
      body: `All targets processed.`,
      urgent: true,
    });
    return { done: true };
  }

  const url = candidate.profile_url.trim();
  const note = args.connectOnly ? undefined : (candidate.first_message?.trim() || undefined);
  console.log(`[send] ${url}${note ? " (with note)" : args.connectOnly ? " (connect-only)" : ""}${args.dryRun ? " [dry-run]" : ""}`);
  const result = await runLinkedInConnectPw({
    profileUrl: url,
    note,
    dryRun: args.dryRun,
    campaignSlug: args.slug,
  });
  const entry: SentEntry = {
    profileUrl: url,
    ok: result.ok,
    note: result.note,
    ts: result.endedAt,
    dryRun: args.dryRun,
    turns: result.turns,
  };
  await appendSent(args.slug, entry);
  await updateTargetRow(args.slug, url, result, args.dryRun);
  if (result.ok && !args.dryRun) {
    await recordPendingInvite({
      slug: args.slug,
      name: candidate.name || url,
      profileUrl: url,
      now: result.endedAt,
    }).catch((err) => {
      console.warn(`[acceptance] failed to record pending invite for ${url}: ${(err as Error).message}`);
    });
  }
  console.log(`  → ${result.ok ? "✓" : "✗"} ${result.note}`);
  if (result.error === "cooldown") {
    const cd = await evaluateCooldown();
    return {
      done: true,
      cooldown: true,
      cooldownUntil: cd.until,
      cooldownReason: cd.reason,
      lastResult: entry,
      lastError:
        cd.reason === "weekly_invite_limit"
          ? "LinkedIn limit has been reached"
          : `LinkedIn cooldown active: ${cd.reason ?? result.note}`,
    };
  }
  return {
    done: false,
    lastResult: entry,
    lastError: result.ok ? null : result.note,
  };
}

function buildStatus(args: CliArgs): SenderStatusSnapshot {
  return {
    slug: args.slug,
    state: "running",
    perDay: args.perDay,
    jitterMinutes: args.jitterMinutes,
    quietHoursLocal: args.quietHoursLocal,
    dryRun: args.dryRun,
    connectOnly: args.connectOnly,
    paceMode: args.paceMode,
    burstTotal: args.burstTotal,
    burstWindowMinutes: args.burstWindowMinutes,
    startedAt: new Date().toISOString(),
    lastTickAt: null,
    nextTickAt: null,
    sentInRun: 0,
    errorsInRun: 0,
    lastError: null,
    lastResult: null,
    cooldownUntil: null,
    cooldownReason: null,
    pid: process.pid,
    updatedAt: new Date().toISOString(),
  };
}

async function persistStatus(slug: string, status: SenderStatusSnapshot): Promise<void> {
  status.updatedAt = new Date().toISOString();
  await writeSenderStatus(slug, status);
}

async function run() {
  const args = parseArgs();
  await fs.mkdir(campaignDir(args.slug), { recursive: true });
  if (!acquireLock(args.slug)) {
    console.error(`another sender is already running for slug "${args.slug}" (see ${senderLock.senderLockFile(args.slug)})`);
    process.exit(1);
  }
  // BUG-A-43: we now hold the real sender.pid lock — clear the parent's
  // pending-spawn marker so the next legitimate start request doesn't
  // have to wait for the stale-steal timeout.
  clearPendingLockFromParent(args.slug);

  // Distinguish signal-aborted runs from clean completion. A cron / launchd
  // job that sees exit 0 treats it as "all targets processed" and won't
  // restart; we want exit 130/143 so the supervisor knows we were interrupted
  // mid-flight. Also append an `aborted` marker to sent.log so a later
  // backfill can identify the partial state. The handler is best-effort:
  // it must complete quickly because Node's signal default exits the process
  // for us if the handler itself stalls.
  let signalled = false;
  const onSignal = (sig: NodeJS.Signals, code: number) => {
    if (signalled) return; // re-entrant guard for double-Ctrl-C
    signalled = true;
    try {
      // Best-effort note in the per-campaign sent log so a downstream
      // process can see we exited mid-run.
      void appendSent(args.slug, {
        aborted: true,
        signal: sig,
        ts: new Date().toISOString(),
      }).catch(() => {/* ignore */});
    } catch {
      /* swallow */
    }
    releaseLock(args.slug);
    // 128 + signal# is the POSIX convention. SIGINT=2 → 130, SIGTERM=15 → 143.
    process.exit(code);
  };
  process.on("SIGINT", () => onSignal("SIGINT", 130));
  process.on("SIGTERM", () => onSignal("SIGTERM", 143));

  const paceLabel =
    args.paceMode === "burst"
      ? `burst=${args.burstTotal}/${args.burstWindowMinutes}m`
      : `perDay=${args.perDay}`;
  console.log(
    `[start] slug=${args.slug} ${paceLabel} jitter=${args.jitterMinutes}m connectOnly=${args.connectOnly} dryRun=${args.dryRun} once=${args.once}`,
  );

  const status = buildStatus(args);
  await persistStatus(args.slug, status);
  let attempted = 0;
  try {
    while (true) {
      status.lastTickAt = new Date().toISOString();
      status.nextTickAt = null;
      status.cooldownUntil = null;
      status.cooldownReason = null;
      await persistStatus(args.slug, status);
      const r = await tick(args);
      if (r.lastResult) {
        status.lastResult = r.lastResult;
        if (r.lastResult.ok) status.sentInRun += 1;
        else status.errorsInRun += 1;
      }
      if (r.lastError !== undefined) {
        status.lastError = r.lastError;
      }
      status.cooldownUntil = r.cooldownUntil ?? null;
      status.cooldownReason = r.cooldownReason ?? null;
      await persistStatus(args.slug, status);
      if (r.done) break;
      attempted += 1;
      if (args.once) break;
      const delay = r.waitMs ?? (r.cooldown
        ? Math.min(10 * 60 * 1000, Math.max(60_000, computeDelayMs(args)))
        : computeDelayMs(args));
      status.nextTickAt = new Date(Date.now() + delay).toISOString();
      await persistStatus(args.slug, status);
      console.log(`[wait] next attempt in ~${Math.round(delay / 60_000)}m`);
      await sleep(delay);
    }
  } finally {
    status.state = "idle";
    status.nextTickAt = null;
    await persistStatus(args.slug, status).catch(() => {/* ignore */});
    releaseLock(args.slug);
    await withTimeout(closeContext(true), "LinkedIn context close", 10_000);
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[fatal]", err);
    process.exit(1);
  });
