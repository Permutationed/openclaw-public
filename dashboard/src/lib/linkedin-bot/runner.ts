import { promises as fs } from "node:fs";
import { join } from "node:path";
import {
  campaignDir,
  readTargets,
  mutateTargets,
} from "@/lib/campaigns/targets";
import { runLinkedInConnectPw, type ConnectPwResult as ConnectResult, type ConnectStep } from "@/lib/linkedin-bot/connect-pw";
import { evaluateCooldown } from "@/lib/linkedin-bot/cooldown";
import { recordPendingInvite } from "@/lib/linkedin-bot/acceptance";
import { refreshLoginStatus } from "@/lib/linkedin-bot/login";
import { notify } from "@/lib/linkedin-bot/notify";
import {
  acquireSenderLockSync,
  releaseSenderLockSync,
  ensureCampaignDir,
} from "@/lib/linkedin-bot/sender-lock";
import { computeBurstDelayMs, msUntilQuietHoursEnd } from "@/lib/pacer/burst";
import { appendJsonlLine } from "@/lib/file-lock";

export { computeBurstDelayMs };

export type { ConnectResult, ConnectStep };

export type SenderState = "idle" | "running" | "stopping";
export type PaceMode = "drip" | "burst";

export interface SenderConfig {
  perDay: number;
  jitterMinutes: number;
  quietHoursLocal: string;
  dryRun: boolean;
  /** Skip personalized notes — send connect-only invites. */
  connectOnly: boolean;
  /** "drip" = perDay+jitter. "burst" = burstTotal sends per burstWindowMinutes. */
  paceMode: PaceMode;
  /** Invites to send per burst window. Ignored when paceMode="drip". */
  burstTotal: number;
  /** Window over which to spread the burst, in minutes. */
  burstWindowMinutes: number;
}

export interface SentEntry {
  profileUrl: string;
  ok: boolean;
  note: string;
  ts: string;
  dryRun?: boolean;
  turns?: number;
}

export interface SenderStatus {
  slug: string;
  state: SenderState;
  perDay: number;
  jitterMinutes: number;
  quietHoursLocal: string;
  dryRun: boolean;
  connectOnly: boolean;
  paceMode: PaceMode;
  burstTotal: number;
  burstWindowMinutes: number;
  startedAt: string | null;
  lastTickAt: string | null;
  nextTickAt: string | null;
  sentInRun: number;
  errorsInRun: number;
  lastError: string | null;
  lastResult: SentEntry | null;
  /** Set when the sender is paused waiting on a cooldown. ISO until time. */
  cooldownUntil: string | null;
  cooldownReason: string | null;
}

interface SenderEntry {
  status: SenderStatus;
  config: SenderConfig;
  abort: AbortController;
  loopHandle: NodeJS.Timeout | null;
  /** Set of profile URLs we've already attempted in this process — local dedupe on top of sent.log. */
  attempted: Set<string>;
  /** Profile URLs currently mid-flight (between picked and result recorded). Cleared in finally. */
  inFlight: Set<string>;
  /**
   * Count of CONSECUTIVE infrastructure throws from runTick (disk full,
   * EROFS, etc.). Distinct from `status.errorsInRun`, which is incremented
   * for ordinary per-target connect failures (already-pending,
   * out-of-network, soft-block) — those are routine LinkedIn outcomes and
   * MUST NOT escalate the runTick exception backoff. Reset to 0 after any
   * successful runTick.
   */
  runTickThrowCount: number;
  /**
   * BUG-A-39 (critical): the promise of the currently-running runTick, or
   * null if no tick is in flight. `runLinkedInConnectPw` intentionally
   * IGNORES the abort signal after the irreversible Send click (so the
   * verify/audit-write can complete), which means the in-flight call may
   * still be writing sent.log, mutating targets.csv, and updating status
   * AFTER `stopDrip` aborted. If we released the cross-process sender lock
   * eagerly, a second sender (CLI or dashboard) could acquire the lock and
   * race the in-flight write — corrupting sent.log or sending the same
   * profile twice. We now keep the registry entry in state="stopping"
   * until this promise settles, then release the lock and drop the entry.
   */
  inFlightTick: Promise<void> | null;
  /**
   * BUG-A-39 follow-up: a single promise that resolves after the entry has
   * fully settled (lock released, entry removed). Tests and follow-up
   * `startDrip` callers can await this to know when it's safe to start a
   * new sender for the same slug.
   */
  stoppedPromise: Promise<void> | null;
}

const REGISTRY = new Map<string, SenderEntry>();

export function getStatus(slug: string): SenderStatus {
  const e = REGISTRY.get(slug);
  if (e) return e.status;
  return {
    slug,
    state: "idle",
    perDay: 20,
    jitterMinutes: 20,
    quietHoursLocal: "22-7",
    dryRun: true,
    connectOnly: false,
    paceMode: "drip",
    burstTotal: 0,
    burstWindowMinutes: 0,
    startedAt: null,
    lastTickAt: null,
    nextTickAt: null,
    sentInRun: 0,
    errorsInRun: 0,
    lastError: null,
    lastResult: null,
    cooldownUntil: null,
    cooldownReason: null,
  };
}

export interface StartOpts extends Partial<SenderConfig> {}

export interface StartDripError {
  ok: false;
  error: string;
  status: SenderStatus;
}

export function startDrip(slug: string, opts: StartOpts = {}): SenderStatus | StartDripError {
  const existing = REGISTRY.get(slug);
  if (existing && existing.status.state !== "idle") {
    return existing.status;
  }
  // Cross-process lock: refuse to start if another process (e.g. CLI sender)
  // already holds the slot for this slug. Avoids #8 (double-send).
  void ensureCampaignDir(slug); // best-effort; lock acquire below also handles ENOENT
  try {
    const lock = acquireSenderLockSync(slug);
    if (!lock.ok) {
      const errStatus: SenderStatus = {
        ...getStatus(slug),
        lastError: `another sender (pid=${lock.heldByPid}) holds ${lock.file}; stop it first`,
      };
      return { ok: false, error: errStatus.lastError ?? "lock held", status: errStatus };
    }
  } catch (err) {
    const errStatus: SenderStatus = {
      ...getStatus(slug),
      lastError: `lock acquire failed: ${(err as Error).message}`,
    };
    return { ok: false, error: errStatus.lastError ?? "lock failure", status: errStatus };
  }
  const paceMode: PaceMode = opts.paceMode === "burst" ? "burst" : "drip";
  const config: SenderConfig = {
    perDay: minInt(opts.perDay ?? 20, 1),
    jitterMinutes: minInt(opts.jitterMinutes ?? 20, 0),
    quietHoursLocal: String(opts.quietHoursLocal ?? "22-7"),
    dryRun: opts.dryRun ?? true,
    connectOnly: opts.connectOnly ?? false,
    paceMode,
    burstTotal: minInt(opts.burstTotal ?? 0, 0),
    burstWindowMinutes: minInt(opts.burstWindowMinutes ?? 0, 0),
  };
  const status: SenderStatus = {
    slug,
    state: "running",
    perDay: config.perDay,
    jitterMinutes: config.jitterMinutes,
    quietHoursLocal: config.quietHoursLocal,
    dryRun: config.dryRun,
    connectOnly: config.connectOnly,
    paceMode: config.paceMode,
    burstTotal: config.burstTotal,
    burstWindowMinutes: config.burstWindowMinutes,
    startedAt: new Date().toISOString(),
    lastTickAt: null,
    nextTickAt: null,
    sentInRun: 0,
    errorsInRun: 0,
    lastError: null,
    lastResult: null,
    cooldownUntil: null,
    cooldownReason: null,
  };
  const entry: SenderEntry = {
    status,
    config,
    abort: new AbortController(),
    loopHandle: null,
    attempted: new Set(),
    inFlight: new Set(),
    runTickThrowCount: 0,
    inFlightTick: null,
    stoppedPromise: null,
  };
  REGISTRY.set(slug, entry);
  // Kick off immediately on first tick — drip pacing applies between subsequent sends.
  scheduleNextTick(slug, 250);
  return status;
}

/**
 * Centralized natural-exit cleanup. Sets state to idle, releases the
 * cross-process sender lock, and drops the registry entry.
 *
 * Previously the cleanup logic only lived in `stopDrip`; natural exits
 * (login required, no targets, burst complete) just flipped state to
 * idle without releasing `sender.pid`, blocking the CLI sender from
 * starting on the same slug while the dashboard process was still alive
 *. Every terminal transition should now route through here.
 */
function becomeIdle(slug: string, entry: SenderEntry): void {
  entry.status.state = "idle";
  entry.status.nextTickAt = null;
  if (entry.loopHandle) {
    clearTimeout(entry.loopHandle);
    entry.loopHandle = null;
  }
  releaseSenderLockSync(slug);
  REGISTRY.delete(slug);
}

export function stopDrip(slug: string): SenderStatus {
  const e = REGISTRY.get(slug);
  if (!e) {
    // Even if we have no in-memory entry, drop any stale lock we own.
    releaseSenderLockSync(slug);
    return getStatus(slug);
  }
  // Idempotent: a second stopDrip while already stopping returns the same
  // entry's status without scheduling another finalizer.
  if (e.status.state === "stopping" && e.stoppedPromise) {
    return e.status;
  }
  e.status.state = "stopping";
  e.abort.abort();
  if (e.loopHandle) {
    clearTimeout(e.loopHandle);
    e.loopHandle = null;
  }
  // BUG-A-39 (critical): we MUST hold the sender lock until the in-flight
  // tick has fully settled. `runLinkedInConnectPw` ignores abort after the
  // irreversible Send click so it can verify the result + write sent.log —
  // the previous implementation released the lock on the next tick of the
  // event loop, allowing a second sender (dashboard or CLI) to acquire the
  // lock and race the in-flight verify/write.
  //
  // The fix: keep the entry in the registry in state="stopping". A
  // follow-up `startDrip` will see the non-idle state and refuse (returns
  // the existing stopping status) — the operator can retry once the
  // sender has fully settled. We finalize (release lock + drop entry)
  // only after the in-flight tick promise resolves.
  //
  // BUG-A-19 collateral: this DOES regress the "fast Pause→Resume" path
  // that A-19's fix optimized for — operator now sees a brief "stopping"
  // window. That's the correct trade for not corrupting sent.log when a
  // real send is mid-verify.
  const finalize = async (): Promise<void> => {
    // Always yield at least one microtask so callers can observe the
    // synchronously-set state="stopping" before we flip to "idle". This
    // matters for status polls that happen between stopDrip and the
    // operator's next refresh — they should see "stopping", not a flash
    // of "idle".
    if (e.inFlightTick) {
      // Swallow any error — runTick's own catch handlers already
      // recorded it on entry.status.lastError. We only need to wait.
      await e.inFlightTick.catch(() => {});
    } else {
      // No tick to wait on, but yield anyway so external observers see
      // the synchronous "stopping" status before we transition to idle.
      await Promise.resolve();
    }
    e.status.state = "idle";
    e.status.nextTickAt = null;
    releaseSenderLockSync(slug);
    // Only drop from REGISTRY if it still points at THIS entry (a
    // pathological re-entry could have replaced it; defensive check).
    if (REGISTRY.get(slug) === e) {
      REGISTRY.delete(slug);
    }
  };
  e.stoppedPromise = finalize();
  return e.status;
}

/**
 * BUG-A-39 (critical) test seam: returns the promise that resolves once
 * `stopDrip` has finalized (in-flight tick settled, lock released, entry
 * dropped). Returns null if the slug is not currently stopping. Tests use
 * this to assert lock-release ordering deterministically; production
 * callers should rely on the polled status snapshot instead.
 */
export function awaitStopped(slug: string): Promise<void> | null {
  const e = REGISTRY.get(slug);
  return e?.stoppedPromise ?? null;
}

export interface SendOneResult {
  status: SenderStatus;
  result: ConnectResult | null;
  skipped?: string;
}

export async function sendOne(
  slug: string,
  opts: { dryRun?: boolean; force?: boolean } = {},
): Promise<SendOneResult & { skipped?: string; gateError?: string }> {
  const dryRun = opts.dryRun ?? true;

  // BUG-A-54 (low): cooldown gate now applies to dryRun too — dry-runs
  // still navigate via Playwright and touch LinkedIn's network. During an
  // active cooldown, even a dry-run can extend the rate-limit window. The
  // exception is reason="manual" (operator override), where dry-runs still
  // make sense as a smoke-test path. The login gate stays no-op for dryRun
  // since the dry-run code path returns early before any real interaction
  // requires being signed in.
  const cd = await evaluateCooldown();
  if (cd.active && (!dryRun || cd.reason !== "manual")) {
    return {
      status: getStatus(slug),
      result: null,
      skipped: "cooldown",
      gateError: `cooldown active (${cd.reason ?? "unknown"}) until ${cd.until ?? "manual clear"} — force does not override cooldowns${dryRun ? " (dryRun also blocked except for manual cooldowns)" : ""}`,
    };
  }
  if (!dryRun && !opts.force) {
    const login = await refreshLoginStatus();
    if (!login.loggedIn) {
      return {
        status: getStatus(slug),
        result: null,
        skipped: "not_logged_in",
        gateError: "not logged into LinkedIn — sign in at /linkedin first",
      };
    }
  }

  // previously sendOne dispatched without holding the sender
  // lock, so a manual one-off send could pick the same target a running
  // drip was about to claim. Acquire the cross-process atomic lock for
  // the duration of tryNext (which itself reads + writes targets.csv).
  //
  // [BUG_AUDIT #033] Dry-run paths ALSO read targets.csv and write
  // sent.log + updateTargetRow (see tryNext), so they need the same lock
  // as real sends. Pre-fix the dry-run branch skipped the lock entirely
  // and could clobber a concurrent real send's CSV write — and a
  // concurrent real send could clobber the dry-run's sent.log append.
  // Acquire the lock for both paths.
  const lock = acquireSenderLockSync(slug);
  if (!lock.ok) {
    return {
      status: getStatus(slug),
      result: null,
      skipped: "sender_busy",
      gateError: `sender lock held by pid ${lock.heldByPid ?? "?"}`,
    };
  }
  try {
    return await tryNext(slug, defaultOneShotOpts(dryRun));
  } finally {
    releaseSenderLockSync(slug);
  }
}

function defaultOneShotOpts(dryRun: boolean): {
  perDay: number;
  jitterMinutes: number;
  quietHoursLocal: string;
  dryRun: boolean;
  connectOnly: boolean;
  paceMode: "drip" | "burst";
  burstTotal: number;
  burstWindowMinutes: number;
} {
  return {
    perDay: 20,
    jitterMinutes: 20,
    quietHoursLocal: "22-7",
    dryRun,
    connectOnly: false,
    paceMode: "drip",
    burstTotal: 0,
    burstWindowMinutes: 0,
  };
}

function scheduleNextTick(slug: string, delayMs: number): void {
  const e = REGISTRY.get(slug);
  if (!e) return;
  const delay = Math.max(0, delayMs);
  e.status.nextTickAt = new Date(Date.now() + delay).toISOString();
  e.loopHandle = setTimeout(() => {
    // BUG-A-39: capture the runTick promise on the entry so `stopDrip`
    // can await it before releasing the sender lock. We assign BEFORE
    // chaining .then/.catch so a synchronous stopDrip in the same tick
    // observes the in-flight promise.
    const tickPromise = runTick(slug)
      .then(() => {
        // Reset on successful runTick so a future infra error starts back at the 60s base.
        const ent = REGISTRY.get(slug);
        if (ent) ent.runTickThrowCount = 0;
      })
      .catch((err) => {
        const ent = REGISTRY.get(slug);
        if (!ent) return;
        ent.status.lastError = (err as Error).message;
        // Backoff keys off consecutive infra throws, not per-target connect failures from tryNext.
        ent.runTickThrowCount += 1;
        if (ent.status.state === "running") {
          const backoffMs = Math.min(
            30 * 60_000,
            60_000 * Math.max(1, ent.runTickThrowCount),
          );
          scheduleNextTick(slug, backoffMs);
        }
      })
      .finally(() => {
        // Clear our slot only if it still points at THIS promise — a
        // re-entrant scheduleNextTick may have replaced it.
        const ent = REGISTRY.get(slug);
        if (ent && ent.inFlightTick === tickPromise) {
          ent.inFlightTick = null;
        }
      });
    e.inFlightTick = tickPromise;
    void tickPromise;
  }, delay);
}

async function runTick(slug: string): Promise<void> {
  const entry = REGISTRY.get(slug);
  if (!entry) return;
  if (entry.status.state !== "running") return;

  entry.status.lastTickAt = new Date().toISOString();

  // Cooldown gate.
  const cd = await evaluateCooldown();
  if (cd.active && cd.until) {
    entry.status.cooldownUntil = cd.until;
    entry.status.cooldownReason = cd.reason;
    entry.status.lastError =
      cd.reason === "weekly_invite_limit"
        ? "LinkedIn limit has been reached"
        : `LinkedIn cooldown active: ${cd.reason ?? "unknown"}`;
    becomeIdle(slug, entry);
    return;
  }
  entry.status.cooldownUntil = null;
  entry.status.cooldownReason = null;

  const login = await refreshLoginStatus();
  if (!login.loggedIn) {
    entry.status.lastError = "not logged into LinkedIn — run /linkedin login first";
    becomeIdle(slug, entry);
    void notify({
      kind: "login_required",
      title: "LinkedIn login required",
      body: [
        `Drip "${slug}" paused — LinkedIn session is missing or expired.`,
        login.message ? `Status: ${login.message}` : null,
        "Open /linkedin and click Sign in to resume.",
      ]
        .filter(Boolean)
        .join("\n"),
    });
    return;
  }

  const quietWait = msUntilQuietHoursEnd(entry.config.quietHoursLocal);
  if (quietWait > 0) {
    scheduleNextTick(slug, Math.min(quietWait, 60 * 60 * 1000));
    return;
  }

  const sendResult = await tryNext(slug, entry.config);

  if (entry.status.state !== "running") return; // stopped mid-tick

  if (sendResult.skipped === "no-targets") {
    becomeIdle(slug, entry);
    void notify({
      kind: "campaign_done",
      title: `Campaign "${slug}" complete`,
      body: [
        `All targets processed.`,
        `Sent this run: ${entry.status.sentInRun}`,
        `Errors this run: ${entry.status.errorsInRun}`,
      ].join("\n"),
      urgent: true,
    });
    return;
  }

  if (sendResult.result?.error === "cooldown") {
    const cd = await evaluateCooldown();
    if (cd.active && cd.until) {
      entry.status.cooldownUntil = cd.until;
      entry.status.cooldownReason = cd.reason;
      entry.status.lastError =
        cd.reason === "weekly_invite_limit"
          ? "LinkedIn limit has been reached"
          : `LinkedIn cooldown active: ${cd.reason ?? "unknown"}`;
      becomeIdle(slug, entry);
      return;
    }
  }

  const delayMs = computeDelayMs(entry.config);
  scheduleNextTick(slug, delayMs);
}

async function tryNext(slug: string, config: SenderConfig): Promise<SendOneResult> {
  const entry = REGISTRY.get(slug);
  const status = entry?.status ?? getStatus(slug);

  // Bail before side effects when the sender has been stopped. (entry missing = sendOne path: still runs.)
  if (entry && entry.status.state !== "running") {
    return { status, result: null, skipped: "stopped" };
  }
  if (entry?.abort.signal.aborted) {
    return { status, result: null, skipped: "stopped" };
  }

  const targets = await readTargets(slug);
  // Disk-backed sent.log includes dry-run entries — a dry-run "burns" the target across process restarts.
  const sentSet = await loadSentSet(slug);
  const candidate = targets.rows.find(
    (r) =>
      r.profile_url.trim() &&
      !sentSet.has(r.profile_url.trim()) &&
      !entry?.attempted.has(r.profile_url.trim()) &&
      // BUG-A-15: also exclude rows currently mid-flight in this process so
      // a re-entrant runTick (shouldn't happen but defense-in-depth) doesn't
      // pick up the same row twice.
      !entry?.inFlight.has(r.profile_url.trim()),
  );

  if (!candidate) {
    return { status, result: null, skipped: "no-targets" };
  }

  const url = candidate.profile_url.trim();
  // BUG-A-15 (medium): the previous code added to `attempted` BEFORE
  // invoking the network. When runLinkedInConnectPw threw (e.g., transient
  // browser launch failure), the catch block recorded ok:false in sent.log
  // — loadSentSet's `if (e.ok === false) continue` then SKIPS that entry
  // on the next tick (so disk-state correctly says "retryable"), but the
  // in-process `attempted` set kept the row blocked for the lifetime of
  // the daemon. The daemon would never retry until restarted.
  //
  // Fix: only add to `attempted` AFTER the call returns (success OR
  // fail-fast outcome). For mid-flight isolation against concurrent
  // tryNext re-entry, use a transient `inFlight` set that's cleared in
  // the finally block so the row can be picked up by the next tick if the
  // process crashes between the network call and the sent.log append.
  entry?.inFlight.add(url);

  let result: ConnectResult;
  try {
    const note = config.connectOnly ? undefined : (candidate.first_message?.trim() || undefined);
    result = await runLinkedInConnectPw({
      profileUrl: url,
      note,
      dryRun: config.dryRun,
      signal: entry?.abort.signal,
      campaignSlug: slug,
    });
    // Successful return path — record permanently in `attempted`.
    entry?.attempted.add(url);
  } catch (err) {
    result = {
      ok: false,
      note: `connect threw: ${(err as Error).message}`,
      profileUrl: url,
      turns: 0,
      steps: [],
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      error: (err as Error).message,
    };
    // DON'T add to `attempted` on throw — sent.log records ok:false and
    // loadSentSet excludes failed entries, so the row IS retryable from
    // disk on next tick. Leaving it OUT of `attempted` keeps it visible
    // in-process too (the previous behavior of permanently blocking the
    // row in this process is the bug A-15 was filed for).
  } finally {
    entry?.inFlight.delete(url);
  }

  const entryAfter: SentEntry = {
    profileUrl: url,
    ok: result.ok,
    note: result.note,
    ts: new Date().toISOString(),
    dryRun: config.dryRun,
    turns: result.turns,
  };
  // BUG_AUDIT #033 (rescue follow-up): dry-run must NOT mutate sent.log,
  // the target sheet, OR the acceptance pending-invite log — all are
  // observable production state. Holding the lock across the dry-run
  // path (per #033's primary fix) gates other writers; this guard makes
  // the dry-run itself non-mutating.
  if (!config.dryRun) {
    await appendSent(slug, entryAfter);
    // Update target row in-place so dashboards reflect outcome.
    await updateTargetRow(slug, url, result, config.dryRun);
    if (result.ok) {
      await recordPendingInvite({
        slug,
        name: candidate.name || url,
        profileUrl: url,
        now: result.endedAt,
      }).catch((err) => {
        console.warn(`[acceptance] failed to record pending invite for ${url}: ${(err as Error).message}`);
      });
    }
  }

  if (entry) {
    entry.status.lastResult = entryAfter;
    if (result.ok) entry.status.sentInRun += 1;
    else {
      entry.status.errorsInRun += 1;
      entry.status.lastError = result.note;
    }
  }

  return { status: entry?.status ?? status, result };
}

async function updateTargetRow(
  slug: string,
  url: string,
  result: ConnectResult,
  dryRun: boolean,
): Promise<void> {
  // Use the per-file lock so the upload route + sender status update don't
  // race (#10). mutateTargets re-reads under the lock, so we always merge
  // the latest CSV state.
  await mutateTargets(slug, (current) => {
    const headers = [...current.headers];
    if (!headers.includes("status")) headers.push("status");
    if (!headers.includes("last_attempt")) headers.push("last_attempt");
    if (!headers.includes("last_error")) headers.push("last_error");
    const rows = current.rows.map((r) => {
      if (r.profile_url.trim() !== url) return r;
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
    return { headers, rows };
  });
}

async function appendSent(slug: string, entry: SentEntry): Promise<void> {
  await appendJsonlLine(join(campaignDir(slug), "sent.log"), entry);
}

/** Profile URLs already attempted (incl. dry-runs); a dry-run permanently burns the target. */
export async function loadSentSet(slug: string): Promise<Set<string>> {
  const file = join(campaignDir(slug), "sent.log");
  const out = new Set<string>();
  try {
    const raw = await fs.readFile(file, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as { profileUrl?: string; ok?: boolean; dryRun?: boolean };
        if (!e?.profileUrl) continue;
        if (e.ok === false) continue;
        out.add(e.profileUrl);
      } catch {
        /* swallow malformed line */
      }
    }
  } catch {
    /* file may not exist yet */
  }
  return out;
}

function minInt(value: number, min: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.round(value));
}

function computeDelayMs(cfg: SenderConfig): number {
  if (cfg.paceMode === "burst" && cfg.burstTotal > 0 && cfg.burstWindowMinutes > 0) {
    return computeBurstDelayMs(cfg.burstTotal, cfg.burstWindowMinutes);
  }
  const baseMin = (24 * 60) / Math.max(1, cfg.perDay);
  const jitter = (Math.random() * 2 - 1) * cfg.jitterMinutes;
  const delayMin = Math.max(1, baseMin + jitter);
  return Math.round(delayMin * 60_000);
}

/** Pure backoff function exposed for tests; kept in sync with scheduleNextTick. */
export function __computeRunTickThrowBackoffMs(throwCount: number): number {
  return Math.min(30 * 60_000, 60_000 * Math.max(1, throwCount));
}

/**
 * Test-only handles that drive a SenderEntry through the throw/recovery
 * lifecycle without standing up a real Playwright session. Mirrors the
 * production registry shape so tests can pin invariants on it.
 */
export const __testRunner = {
  registry: REGISTRY,
  /** Insert a synthetic SenderEntry and return it. */
  installSyntheticEntry(slug: string): SenderEntry {
    const status = getStatus(slug);
    status.state = "running";
    const entry: SenderEntry = {
      status,
      config: {
        perDay: 20,
        jitterMinutes: 20,
        quietHoursLocal: "22-7",
        dryRun: true,
        connectOnly: false,
        paceMode: "drip",
        burstTotal: 0,
        burstWindowMinutes: 0,
      },
      abort: new AbortController(),
      loopHandle: null,
      attempted: new Set(),
      inFlight: new Set(),
      runTickThrowCount: 0,
      inFlightTick: null,
      stoppedPromise: null,
    };
    REGISTRY.set(slug, entry);
    return entry;
  },
  removeEntry(slug: string): void {
    const e = REGISTRY.get(slug);
    if (e?.loopHandle) clearTimeout(e.loopHandle);
    REGISTRY.delete(slug);
  },
};
