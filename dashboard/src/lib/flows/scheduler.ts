import { randomUUID } from "node:crypto";
import { FLOWS } from "@/lib/flows/registry";
import { parseCron, nextRunAfter } from "@/lib/flows/cron-expr";
import {
  loadAutomations,
  setEntry,
  type AutomationsConfig,
  type AutomationEntry,
} from "@/lib/flows/automations-config";

// Boot-scoped UUID identifies our process across restarts; pid alone is ambiguous (recycled OS pids; failed end-of-run setEntry leaves stale pid).
const BOOT_UUID = randomUUID();
export function __schedulerBootUuid(): string {
  return BOOT_UUID;
}

interface SchedulerHandle {
  stop: () => void;
  ticks: number;
}

declare global {
  // eslint-disable-next-line no-var
  var __openclawFlowScheduler: SchedulerHandle | undefined;
}

const TICK_INTERVAL_MS = 60_000; // every minute
const inFlight = new Set<string>();
/**
 * D#11: pending-flow promises keyed by name. We track the underlying
 * `flow.run()` promise here so a future enhancement can `await` the
 * actual settlement (rather than relying solely on the .finally() to
 * clear `inFlight`). The map's lifecycle mirrors `inFlight`: set on
 * spawn, deleted in the .finally() when the underlying promise settles.
 */
const pendingFlows: Map<string, Promise<unknown>> = new Map();
// Stale-pid window: if `lastStartedAt` is older than this AND the recorded
// pid is not the current process, treat it as a leftover from a crashed
// run rather than an in-progress flow. 30 minutes is well past the longest
// realistic flow duration in this repo (ship_via_claude is the slowest).
const STALE_STARTED_MS = 30 * 60_000;
// Tick-level lock: only one runDueFlows iteration may be in flight at a
// time. Without this, two ticks could overlap in the I/O-bound section
// and observe stale lastRunAt values for the same flow.
let tickInFlight = false;

/**
 * Boot-time scheduler. Loops every minute, walks the registry, fires any flow
 * whose effective cron is due. Skips flows with no cron, no notify recipient
 * (unless the flow self-notifies), or already in flight.
 */
export function startScheduler(): SchedulerHandle {
  if (globalThis.__openclawFlowScheduler) {
    return globalThis.__openclawFlowScheduler;
  }
  // [D-7] Reset module-level tick state on every fresh start. After
  // parkSubsystems() stops the scheduler, a stale tick still in flight may
  // have left tickInFlight=true; without resetting, the first tick of the
  // new scheduler is silently skipped. inFlight is per-flow so we don't
  // wholesale-clear it (a flow may legitimately still be running across
  // park, since withTimeout doesn't cancel — see D-11).
  tickInFlight = false;
  let stopped = false;
  let ticks = 0;
  const tick = async () => {
    if (stopped) return;
    if (tickInFlight) {
      // Skip overlapping tick — the prior runDueFlows is still doing I/O.
      return;
    }
    tickInFlight = true;
    ticks += 1;
    try {
      await runDueFlows();
    } catch (err) {
      console.warn("[scheduler] tick error:", (err as Error).message);
    } finally {
      tickInFlight = false;
    }
  };
  void tick();
  const handle = setInterval(() => void tick(), TICK_INTERVAL_MS);
  if (typeof (handle as { unref?: () => void }).unref === "function") {
    (handle as { unref?: () => void }).unref?.();
  }
  const sched: SchedulerHandle = {
    stop: () => {
      stopped = true;
      clearInterval(handle);
      globalThis.__openclawFlowScheduler = undefined;
    },
    ticks: 0,
  };
  Object.defineProperty(sched, "ticks", { get: () => ticks });
  globalThis.__openclawFlowScheduler = sched;
  return sched;
}

async function runDueFlows(): Promise<void> {
  const cfg = await loadAutomations();
  const now = new Date();
  for (const [name, flow] of Object.entries(FLOWS)) {
    const entry = cfg.flows[name];
    if (!entry || !entry.enabled) continue;
    const cronExpr = entry.cron ?? flow.defaultCron;
    if (!cronExpr) continue;
    if (!isDue(cronExpr, entry.lastRunAt, now)) continue;
    if (inFlight.has(name)) continue;
    if (isProbablyRunningElsewhere(entry, now.getTime())) {
      // Another process (or this one before a restart) marked the flow as
      // started recently. Don't double-fire — the surviving process will
      // either finish and update lastRunAt, or its lastStartedAt will age
      // out and we'll pick it up on a subsequent tick.
      continue;
    }
    inFlight.add(name);
    // do NOT release `inFlight` on the outer .finally —
    // runOne may return on timeout while the underlying flow.run is still
    // running. runOne's INNER .finally on the actual flow promise releases
    // inFlight only after the real work completes, preventing a duplicate
    // spawn on the next tick.
    void runOne(name, cfg, entry);
  }
}

function isProbablyRunningElsewhere(entry: AutomationEntry, nowMs: number): boolean {
  if (!entry.lastStartedAt) return false;
  const startedMs = Date.parse(entry.lastStartedAt);
  if (!Number.isFinite(startedMs)) return false;
  const age = nowMs - startedMs;
  if (age > STALE_STARTED_MS) return false; // crashed run; reclaimable
  // Same boot + inFlight cleared = that run finished even if persistence is pending. BOOT_UUID, not pid (pids recycle).
  if (entry.lastStartedBootUuid === BOOT_UUID) return false;
  return true;
}

// [BUG_AUDIT #114] Track which (cron, message) pairs we've already warned
// about so a malformed expression doesn't spam the log every tick.
const warnedBadCron = new Set<string>();

function isDue(
  cron: string,
  lastRunAt: string | undefined,
  now: Date,
): boolean {
  let parsed;
  try {
    parsed = parseCron(cron);
  } catch (err) {
    // [BUG_AUDIT #114] Surface bad cron expressions loudly. Pre-fix this
    // returned false silently and the flow never fired — the operator's
    // typo was indistinguishable from "not due yet". Log once per (cron,
    // error) pair so a misconfigured flow becomes visible without spam.
    const key = `parse:${cron}:${(err as Error).message}`;
    if (!warnedBadCron.has(key)) {
      warnedBadCron.add(key);
      console.warn(
        `[scheduler] cron '${cron}' is invalid; flow will never fire until fixed: ${(err as Error).message}`,
      );
    }
    return false;
  }
  // Anchor "previous tick" search at the last run (or 1 day ago if absent).
  const anchor = lastRunAt
    ? new Date(lastRunAt)
    : new Date(now.getTime() - 24 * 60 * 60 * 1000);
  let next: Date;
  try {
    next = nextRunAfter(parsed, anchor);
  } catch (err) {
    const key = `next:${cron}:${(err as Error).message}`;
    if (!warnedBadCron.has(key)) {
      warnedBadCron.add(key);
      console.warn(
        `[scheduler] cron '${cron}' has no next run within 1 year: ${(err as Error).message}`,
      );
    }
    return false;
  }
  return next.getTime() <= now.getTime();
}

/** Test seam: clear the warned-cron memo so unit tests see warnings. */
export function __resetCronWarningsForTests(): void {
  warnedBadCron.clear();
}

/**
 * [BUG_AUDIT #028] Release the in-flight slot when the start-marker
 * persistence fails. We use this dedicated helper (rather than calling
 * `inFlight.delete(name)` inline) so the D#11 invariant — "exactly ONE
 * `inFlight.delete(name)` call, inside the flowPromise.finally" — stays
 * intact for the timeout-vs-actual-settlement contract. The
 * start-marker failure path is a different lifecycle: the flow never
 * actually ran, so cleanup happens BEFORE flowPromise is created.
 */
function releaseStartMarkerFailure(name: string): void {
  inFlight.delete(name);
  pendingFlows.delete(name);
}

/**
 * previously a hung flow stayed in `inFlight` forever and was
 * never re-scheduled. Each flow run is wrapped in a 10-minute watchdog;
 * on timeout we record the failed state so the scheduler can re-attempt
 * on the next due tick.
 *
 * the abandoned (timed-out) flow promise keeps running
 * — withTimeout doesn't cancel it. To prevent a duplicate spawn on the
 * next tick we keep the entry in `inFlight` until the underlying promise
 * actually settles (separately from the timeout-driven setEntry write).
 */
const FLOW_TIMEOUT_MS = 10 * 60 * 1000;

async function runOne(
  name: string,
  cfg: AutomationsConfig,
  entry: AutomationEntry,
): Promise<void> {
  const flow = FLOWS[name];
  if (!flow) return;
  const args: Record<string, unknown> = { ...entry.args };
  if (!args.notify && cfg.defaultNotify) {
    args.notify = cfg.defaultNotify;
  }
  console.log("[scheduler] firing flow:", name);
  // Pre-stamp BEFORE invoking the flow so:
  //   1. A restarted process sees lastRunAt advanced and waits for the next
  //      cron boundary instead of double-firing.
  //   2. A crashed process leaves a started-marker (pid + boot uuid) that
  //      can be reclaimed via STALE_STARTED_MS without same-pid ambiguity.
  //   3. The UI doesn't show stale lastRunOk/lastError against a new run.
  const startedAt = new Date().toISOString();
  try {
    await setEntry(name, {
      lastRunAt: startedAt,
      lastRunOk: undefined,
      lastError: undefined,
      lastStartedAt: startedAt,
      lastStartedPid: process.pid,
      lastStartedBootUuid: BOOT_UUID,
    });
  } catch (err) {
    // [BUG_AUDIT #028] Fail closed if we cannot persist the start marker.
    // Without a durable lastRunAt/lastStartedAt, a crash or a second
    // process would have no signal that this flow is in flight — the
    // very next tick would fire it again, doubling side effects (PR
    // creation, email send, LinkedIn invite, etc.). Release the
    // in-process slot via the dedicated start-marker-failure path
    // (NOT the timeout/finally path which #D11 reserves for actual
    // flow promise settlement) and surface the failure so the next
    // tick re-attempts.
    const msg = (err as Error).message;
    console.warn(`[scheduler] failed to persist start marker for ${name}; aborting tick:`, msg);
    releaseStartMarkerFailure(name);
    return;
  }

  const { withTimeout } = await import("@/lib/with-timeout");
  const flowPromise = flow.run(args);
  // D#11: track the underlying promise's actual completion separately
  // from the timeout. The timeout forces our write of "failed", but the
  // flow may still be running. Keep `inFlight` set until it ACTUALLY
  // settles — a duplicate spawn while the original is still doing
  // side-effects is worse than waiting one extra tick for the slot.
  // The single inFlight slot release in the .finally below is the
  // ONLY place that releases the per-flow slot.
  pendingFlows.set(name, flowPromise);
  let timedOutLogged = false;
  void flowPromise
    .catch(() => undefined)
    .finally(() => {
      if (timedOutLogged) {
        console.warn(`[scheduler] flow ${name} finally settled after timeout`);
      }
      inFlight.delete(name);
      pendingFlows.delete(name);
    });
  try {
    const result = await withTimeout(flowPromise, FLOW_TIMEOUT_MS, `flow:${name}`);
    await setEntry(name, {
      lastRunAt: startedAt,
      lastRunOk: result.ok,
      lastError: result.error,
      lastStartedAt: undefined,
      lastStartedPid: undefined,
      lastStartedBootUuid: undefined,
    });
  } catch (err) {
    timedOutLogged = (err as Error).name === "TimeoutError";
    await setEntry(name, {
      lastRunAt: startedAt,
      lastRunOk: false,
      lastError: (err as Error).message,
      lastStartedAt: undefined,
      lastStartedPid: undefined,
      lastStartedBootUuid: undefined,
    });
    // D#11: deliberately do NOT release `inFlight` on timeout. The
    // previous implementation cleared it here, which let the next tick
    // spawn a duplicate while the original promise was still running.
    // Trade-off: a hung flow whose underlying promise NEVER settles
    // will leak the slot for the boot lifetime. We accept that, because
    // the alternative (silent duplicate spawns mutating shared state)
    // was the bug. The .finally() on flowPromise above is the only
    // place that releases the slot.
  }
}
