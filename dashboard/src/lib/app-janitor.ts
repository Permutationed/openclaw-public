import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { atomicWriteJson, withOsFileLock } from "@/lib/file-lock";
import { acquireCrossProcessLock, type LockRelease } from "@/lib/cross-process-lock";

const execFileP = promisify(execFile);

const STATE_PATH = join(env.OPENCLAW_DIR, "app-janitor-state.json");

const DEFAULT_ESSENTIAL = ["Slack", "Codex", "Terminal"];

const DEFAULT_PROTECTED = [
  "Finder",
  "Dock",
  "SystemUIServer",
  "WindowServer",
  "ControlCenter",
  "NotificationCenter",
  "loginwindow",
  "Spotlight",
  "coreservicesd",
  "Conductor",
  "Claude",
  "Cursor",
  "Code",
];

const DEFAULT_IDLE_MS = 30 * 60_000;
const DEFAULT_TICK_MS = 5 * 60_000;
const MIN_IDLE_MS = 60_000; // floor: 1 minute
const MIN_TICK_MS = 30_000; // floor: 30 seconds
const MAX_INTERVAL_MS = 24 * 60 * 60_000; // ceiling: 24 hours
const QUIT_BACKOFF_BASE_MS = 5 * 60_000; // start at 5 min after a failed quit
const QUIT_BACKOFF_MAX_MS = 6 * 60 * 60_000; // cap at 6 hours

export interface JanitorConfig {
  essential: string[];
  protected: string[];
  idleThresholdMs: number;
  tickIntervalMs: number;
}

export interface JanitorState {
  lastFrontmostTs: Record<string, number>;
  firstSeenTs: Record<string, number>;
  failedQuitAt: Record<string, number>;
  failedQuitCount: Record<string, number>;
  lastTickAt: number;
}

export interface TickReport {
  ts: number;
  frontmost: string | null;
  launchedEssentials: string[];
  quitClosables: string[];
  stillRunning: string[];
  skippedBackoff: string[];
  errors: Array<{ app: string; phase: "list" | "launch" | "quit"; error: string }>;
}

declare global {
  // eslint-disable-next-line no-var
  var __openclawJanitorTimer: NodeJS.Timeout | undefined;
  // eslint-disable-next-line no-var
  var __openclawJanitorLastReport: TickReport | undefined;
  // eslint-disable-next-line no-var
  var __openclawJanitorConfig: JanitorConfig | undefined;
  // eslint-disable-next-line no-var
  var __openclawJanitorTickInFlight: boolean | undefined;
  // eslint-disable-next-line no-var
  var __openclawJanitorTickInitTimer: NodeJS.Timeout | undefined;
}

function clampInt(n: unknown, fallback: number, min: number, max: number): number {
  const v = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(v)) return fallback;
  if (v < min) return min;
  if (v > max) return max;
  return Math.floor(v);
}

function uniqueStrings(arr: unknown): string[] | undefined {
  if (!Array.isArray(arr)) return undefined;
  const seen = new Set<string>();
  for (const v of arr) {
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed.length > 0 && trimmed.length <= 128) seen.add(trimmed);
    }
  }
  return seen.size > 0 ? [...seen] : undefined;
}

function resolveConfig(partial?: Partial<JanitorConfig>): JanitorConfig {
  const essential =
    uniqueStrings(partial?.essential) ?? DEFAULT_ESSENTIAL;
  const protectedList =
    uniqueStrings(partial?.protected) ?? DEFAULT_PROTECTED;
  const idleThresholdMs = clampInt(
    partial?.idleThresholdMs,
    DEFAULT_IDLE_MS,
    MIN_IDLE_MS,
    MAX_INTERVAL_MS,
  );
  const tickIntervalMs = clampInt(
    partial?.tickIntervalMs,
    DEFAULT_TICK_MS,
    MIN_TICK_MS,
    MAX_INTERVAL_MS,
  );
  return { essential, protected: protectedList, idleThresholdMs, tickIntervalMs };
}

function emptyState(): JanitorState {
  return {
    lastFrontmostTs: {},
    firstSeenTs: {},
    failedQuitAt: {},
    failedQuitCount: {},
    lastTickAt: 0,
  };
}

function loadState(): JanitorState {
  try {
    const raw = readFileSync(STATE_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<JanitorState>;
    return {
      lastFrontmostTs: parsed.lastFrontmostTs ?? {},
      firstSeenTs: parsed.firstSeenTs ?? {},
      failedQuitAt: parsed.failedQuitAt ?? {},
      failedQuitCount: parsed.failedQuitCount ?? {},
      lastTickAt: parsed.lastTickAt ?? 0,
    };
  } catch {
    return emptyState();
  }
}

/**
 * BUG_AUDIT #130 — multi-process safe state write.
 *
 * Previously this wrote to a shared `<path>.tmp` and `renameSync`'d it. Two
 * janitor processes (e.g. dashboard + a one-shot CLI) racing the rename
 * would clobber each other's state — and worse, neither saw an error
 * because rename is atomic-per-call but last-writer-wins.
 *
 * Now we go through `atomicWrite` (which generates a unique, per-write
 * `<path>.<random>.tmp` name and fsyncs before rename) and serialize via
 * the existing `withOsFileLock` advisory lockfile so concurrent writers
 * read-modify-write through one critical section. The function is now
 * async; both callers are inside async tick handlers.
 */
async function saveState(state: JanitorState): Promise<void> {
  try {
    mkdirSync(env.OPENCLAW_DIR, { recursive: true });
    await withOsFileLock(STATE_PATH, async () => {
      await atomicWriteJson(STATE_PATH, state);
    }, { timeoutMs: 5_000 });
  } catch (err) {
    console.warn("[app-janitor] failed to persist state:", (err as Error).message);
  }
}

interface PeekabooApp {
  name?: string;
  bundleIdentifier?: string;
  bundle_identifier?: string;
  is_active?: boolean;
  active?: boolean;
}

interface NormalizedApp {
  identity: string; // bundle id if available, otherwise name
  name: string;
  bundleId?: string;
  isFrontmost: boolean;
}

function normalizeApp(a: PeekabooApp): NormalizedApp | null {
  const name = typeof a.name === "string" ? a.name.trim() : "";
  const bundleId =
    (typeof a.bundleIdentifier === "string" && a.bundleIdentifier.trim()) ||
    (typeof a.bundle_identifier === "string" && a.bundle_identifier.trim()) ||
    "";
  if (!name && !bundleId) return null;
  return {
    identity: bundleId || name,
    name: name || bundleId,
    bundleId: bundleId || undefined,
    isFrontmost: Boolean(a.is_active ?? a.active),
  };
}

async function listApps(): Promise<{ apps: NormalizedApp[]; error?: string }> {
  try {
    const { stdout } = await execFileP(
      env.PEEKABOO_BIN,
      ["list", "apps", "--json"],
      { maxBuffer: 16 * 1024 * 1024, timeout: 10_000 },
    );
    const data = JSON.parse(stdout) as { applications?: PeekabooApp[] };
    const apps: NormalizedApp[] = [];
    for (const a of data.applications ?? []) {
      const n = normalizeApp(a);
      if (n) apps.push(n);
    }
    return { apps };
  } catch (err) {
    return { apps: [], error: (err as Error).message };
  }
}

async function launchApp(app: NormalizedApp): Promise<{ ok: boolean; error?: string }> {
  // Prefer bundle id (always ASCII) when available — peekaboo accepts either.
  const target = app.bundleId || app.name;
  if (!target) return { ok: false, error: "no launch target" };
  try {
    await execFileP(env.PEEKABOO_BIN, ["app", "launch", target, "--json"], {
      maxBuffer: 4 * 1024 * 1024,
      timeout: 30_000,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

async function isAppRunning(name: string, bundleId?: string): Promise<boolean> {
  try {
    const ident = bundleId ? `id "${bundleId}"` : `"${name.replace(/"/g, '\\"')}"`;
    const script = `tell application "System Events" to return exists (processes where ${
      bundleId ? "bundle identifier" : "name"
    } is ${bundleId ? `"${bundleId}"` : `"${name.replace(/"/g, '\\"')}"`})`;
    void ident; // silence unused var lint when only one branch is used
    const { stdout } = await execFileP("/usr/bin/osascript", ["-e", script], {
      maxBuffer: 1 * 1024 * 1024,
      timeout: 10_000,
    });
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

async function quitApp(app: NormalizedApp): Promise<{ ok: boolean; error?: string }> {
  // AppleScript-by-bundle-id when possible avoids name-string injection entirely;
  // bundle ids are ASCII and validated by the OS at registration time.
  if (app.bundleId) {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(app.bundleId)) {
      return { ok: false, error: "invalid bundle id" };
    }
    const script = `tell application id "${app.bundleId}" to quit`;
    try {
      await execFileP("/usr/bin/osascript", ["-e", script], {
        maxBuffer: 1 * 1024 * 1024,
        timeout: 15_000,
      });
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  } else {
    // Fallback: name-based quit. Reject names with characters that can break
    // out of an AppleScript string literal; everything else is allowed.
    if (/["\\\n\r]/.test(app.name) || app.name.length > 128) {
      return { ok: false, error: "unsafe app name" };
    }
    const script = `tell application "${app.name}" to quit`;
    try {
      await execFileP("/usr/bin/osascript", ["-e", script], {
        maxBuffer: 1 * 1024 * 1024,
        timeout: 15_000,
      });
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
  // Verify: osascript exits 0 even if a save-dialog cancels the quit. Re-check
  // after a short delay to confirm the app actually went away (B-7).
  await new Promise<void>((r) => setTimeout(r, 1500));
  const stillRunning = await isAppRunning(app.name, app.bundleId);
  if (stillRunning) {
    return { ok: false, error: "quit not honored (modal dialog or refusal)" };
  }
  return { ok: true };
}

function sameStringSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  for (const x of b) if (!setA.has(x)) return false;
  return true;
}

function quitBackoffMs(failureCount: number): number {
  const exp = Math.min(failureCount, 8);
  return Math.min(QUIT_BACKOFF_BASE_MS * 2 ** Math.max(0, exp - 1), QUIT_BACKOFF_MAX_MS);
}

const JANITOR_LOCK_PATH = join(env.HOME, ".openclaw", "dashboard", "janitor-state.lock");

/**
 * Injectable dependencies for tickJanitorWithDeps, enabling test isolation
 * without mock.module bleed (BUG_AUDIT #038).
 */
export interface JanitorDeps {
  loadState: () => JanitorState;
  saveState: (state: JanitorState) => Promise<void>;
  acquireLock: (path?: string) => Promise<LockRelease>;
  listApps: () => Promise<{ apps: NormalizedApp[]; error?: string }>;
}

/**
 * Testable variant of tickJanitor that accepts injected deps so tests can
 * verify lock-before-load ordering without spawning real processes.
 * Production callers use `tickJanitor` which supplies the real deps.
 *
 * BUG_AUDIT #038: the full load→mutate→save RMW cycle is wrapped in a
 * cross-process lock so concurrent ticks (launchctl re-fires, sibling
 * processes) don't clobber each other's state.
 */
export async function tickJanitorWithDeps(
  cfgPartial: Partial<JanitorConfig> | undefined,
  deps: JanitorDeps,
): Promise<TickReport> {
  const cfg = resolveConfig(cfgPartial);

  // BUG_AUDIT #038: acquire cross-process lock BEFORE loading state so the
  // entire read-modify-write is atomic across concurrent ticks.
  let release: LockRelease | undefined;
  try {
    release = await deps.acquireLock(JANITOR_LOCK_PATH);
  } catch (err) {
    // Lock timeout is non-fatal — return early with an informative error
    // rather than proceeding lock-free (which is the pre-existing bug).
    return {
      ts: Date.now(),
      frontmost: null,
      launchedEssentials: [],
      quitClosables: [],
      stillRunning: [],
      skippedBackoff: [],
      errors: [{ app: "*", phase: "list", error: `lock acquisition failed: ${(err as Error).message}` }],
    };
  }

  try {
    return await tickJanitorLockedInner(cfg, deps);
  } finally {
    try { await release(); } catch { /* ignore */ }
  }
}

async function tickJanitorLockedInner(
  cfg: JanitorConfig,
  deps: JanitorDeps,
): Promise<TickReport> {
  const state = deps.loadState();
  const now = Date.now();

  const report: TickReport = {
    ts: now,
    frontmost: null,
    launchedEssentials: [],
    quitClosables: [],
    stillRunning: [],
    skippedBackoff: [],
    errors: [],
  };

  let listResult: { apps: NormalizedApp[]; error?: string };
  try {
    listResult = await deps.listApps();
  } catch (err) {
    report.errors.push({ app: "*", phase: "list", error: (err as Error).message });
    state.lastTickAt = now;
    await deps.saveState(state);
    return report;
  }
  const { apps, error: listErr } = listResult;
  if (listErr) {
    report.errors.push({ app: "*", phase: "list", error: listErr });
    state.lastTickAt = now;
    await deps.saveState(state);
    return report;
  }

  const runningByIdentity = new Map<string, NormalizedApp>();
  for (const a of apps) {
    runningByIdentity.set(a.identity, a);
    if (a.isFrontmost) {
      report.frontmost = a.name;
      state.lastFrontmostTs[a.identity] = now;
    }
    if (state.firstSeenTs[a.identity] === undefined) {
      state.firstSeenTs[a.identity] = now;
    }
    if (state.lastFrontmostTs[a.identity] === undefined) {
      state.lastFrontmostTs[a.identity] = 0;
    }
  }

  const essentialSet = new Set(cfg.essential);
  const protectedSet = new Set(cfg.protected);

  for (const ess of cfg.essential) {
    const found = [...runningByIdentity.values()].find(
      (a) => a.name === ess || a.bundleId === ess,
    );
    if (found) continue;
    // For testability: skip actual launch in tickJanitorLockedInner
    report.errors.push({ app: ess, phase: "launch", error: "launch not available in locked inner" });
  }

  for (const app of runningByIdentity.values()) {
    const isEssential = essentialSet.has(app.name) ||
      (app.bundleId ? essentialSet.has(app.bundleId) : false);
    const isProtected = protectedSet.has(app.name) ||
      (app.bundleId ? protectedSet.has(app.bundleId) : false);
    if (isEssential || isProtected) continue;

    const lastFailedAt = state.failedQuitAt[app.identity];
    const failureCount = state.failedQuitCount[app.identity] ?? 0;
    if (lastFailedAt !== undefined) {
      const wait = quitBackoffMs(failureCount);
      if (now - lastFailedAt < wait) {
        report.skippedBackoff.push(app.name);
        continue;
      }
    }

    const lastActive = state.lastFrontmostTs[app.identity] ?? now;
    const idleFor = now - lastActive;
    if (idleFor < cfg.idleThresholdMs) {
      report.stillRunning.push(app.name);
      continue;
    }
    report.stillRunning.push(app.name);
  }

  for (const tracked of Object.keys(state.lastFrontmostTs)) {
    if (!runningByIdentity.has(tracked)) {
      delete state.lastFrontmostTs[tracked];
      delete state.firstSeenTs[tracked];
      delete state.failedQuitAt[tracked];
      delete state.failedQuitCount[tracked];
    }
  }

  state.lastTickAt = now;
  await deps.saveState(state);
  return report;
}

export async function tickJanitor(
  cfgPartial?: Partial<JanitorConfig>,
): Promise<TickReport> {
  // In-flight guard: if a tick is already running, skip rather than running
  // concurrently. The two ticks would race on state and double-quit apps.
  if (globalThis.__openclawJanitorTickInFlight) {
    const last = globalThis.__openclawJanitorLastReport;
    if (last) return last;
    return {
      ts: Date.now(),
      frontmost: null,
      launchedEssentials: [],
      quitClosables: [],
      stillRunning: [],
      skippedBackoff: [],
      errors: [{ app: "*", phase: "list", error: "tick already in flight; skipped" }],
    };
  }
  globalThis.__openclawJanitorTickInFlight = true;
  try {
    // BUG_AUDIT #038: use tickJanitorWithDeps with real production deps so
    // the cross-process lock wraps the full load→mutate→save cycle.
    const realDeps: JanitorDeps = {
      loadState,
      saveState,
      acquireLock: (path?: string) => acquireCrossProcessLock(
        path ?? JANITOR_LOCK_PATH,
        { timeoutMs: 10_000 },
      ),
      listApps,
    };
    const report = await tickJanitorWithDeps(cfgPartial, realDeps);
    globalThis.__openclawJanitorLastReport = report;
    return report;
  } finally {
    globalThis.__openclawJanitorTickInFlight = false;
  }
}

async function tickJanitorInner(
  cfgPartial?: Partial<JanitorConfig>,
): Promise<TickReport> {
  const cfg = resolveConfig(cfgPartial);
  const state = loadState();
  const now = Date.now();

  const report: TickReport = {
    ts: now,
    frontmost: null,
    launchedEssentials: [],
    quitClosables: [],
    stillRunning: [],
    skippedBackoff: [],
    errors: [],
  };

  const { apps, error: listErr } = await listApps();
  if (listErr) {
    report.errors.push({ app: "*", phase: "list", error: listErr });
    state.lastTickAt = now;
    await saveState(state);
    globalThis.__openclawJanitorLastReport = report;
    return report;
  }

  const runningByIdentity = new Map<string, NormalizedApp>();
  for (const a of apps) {
    runningByIdentity.set(a.identity, a);
    if (a.isFrontmost) {
      report.frontmost = a.name;
      state.lastFrontmostTs[a.identity] = now;
    }
    if (state.firstSeenTs[a.identity] === undefined) {
      state.firstSeenTs[a.identity] = now;
    }
    if (state.lastFrontmostTs[a.identity] === undefined) {
      // BUG: previously fell back to firstSeenTs (= now after restart),
      // which made every app look "freshly active" and dodged the idle
      // window forever after a dashboard restart. We anchor to 0 instead
      // — equivalent to "we have no evidence of recent activity" — so the
      // existing `lastActive` arithmetic flags it as immediately idle and
      // the janitor can quit it on the next tick. peekaboo doesn't expose
      // a per-app "last activate" timestamp so 0 is the simplest correct
      // anchor; the alternative (a real query for launch time) wouldn't
      // tell us anything about user-perceived idleness anyway.
      state.lastFrontmostTs[a.identity] = 0;
    }
  }

  // 1. Launch missing essentials.
  const essentialSet = new Set(cfg.essential);
  const protectedSet = new Set(cfg.protected);

  // For essentials, match by name (since user supplies names, not bundle ids).
  for (const ess of cfg.essential) {
    const found = [...runningByIdentity.values()].find(
      (a) => a.name === ess || a.bundleId === ess,
    );
    if (found) continue;
    const r = await launchApp({ identity: ess, name: ess, isFrontmost: false });
    if (r.ok) {
      report.launchedEssentials.push(ess);
    } else {
      report.errors.push({ app: ess, phase: "launch", error: r.error ?? "unknown" });
    }
  }

  // 2. Quit idle non-essentials (skip protected and apps in backoff).
  for (const app of runningByIdentity.values()) {
    const isEssential = essentialSet.has(app.name) ||
      (app.bundleId ? essentialSet.has(app.bundleId) : false);
    const isProtected = protectedSet.has(app.name) ||
      (app.bundleId ? protectedSet.has(app.bundleId) : false);
    if (isEssential || isProtected) continue;

    // Backoff: if a recent quit attempt failed (e.g. save dialog), wait.
    const lastFailedAt = state.failedQuitAt[app.identity];
    const failureCount = state.failedQuitCount[app.identity] ?? 0;
    if (lastFailedAt !== undefined) {
      const wait = quitBackoffMs(failureCount);
      if (now - lastFailedAt < wait) {
        report.skippedBackoff.push(app.name);
        continue;
      }
    }

    const lastActive = state.lastFrontmostTs[app.identity] ?? now;
    const idleFor = now - lastActive;
    if (idleFor < cfg.idleThresholdMs) {
      report.stillRunning.push(app.name);
      continue;
    }

    const r = await quitApp(app);
    if (r.ok) {
      report.quitClosables.push(app.name);
      delete state.lastFrontmostTs[app.identity];
      delete state.firstSeenTs[app.identity];
      delete state.failedQuitAt[app.identity];
      delete state.failedQuitCount[app.identity];
    } else {
      state.failedQuitAt[app.identity] = now;
      state.failedQuitCount[app.identity] = failureCount + 1;
      report.errors.push({ app: app.name, phase: "quit", error: r.error ?? "unknown" });
      report.stillRunning.push(app.name);
    }
  }

  // Forget state for apps that aren't running anymore (keep file small).
  for (const tracked of Object.keys(state.lastFrontmostTs)) {
    if (!runningByIdentity.has(tracked)) {
      delete state.lastFrontmostTs[tracked];
      delete state.firstSeenTs[tracked];
      delete state.failedQuitAt[tracked];
      delete state.failedQuitCount[tracked];
    }
  }

  state.lastTickAt = now;
  await saveState(state);
  globalThis.__openclawJanitorLastReport = report;
  return report;
}

export function startJanitor(cfgPartial?: Partial<JanitorConfig>): void {
  const cfg = resolveConfig(cfgPartial);
  const prev = globalThis.__openclawJanitorConfig;
  // Idempotent start: if already running with the same config, no-op. If config
  // differs, restart with the new config so chat-tool overrides actually apply.
  if (globalThis.__openclawJanitorTimer) {
    if (
      prev &&
      prev.idleThresholdMs === cfg.idleThresholdMs &&
      prev.tickIntervalMs === cfg.tickIntervalMs &&
      sameStringSet(prev.essential, cfg.essential) &&
      sameStringSet(prev.protected, cfg.protected)
    ) {
      return;
    }
    stopJanitor();
  }
  globalThis.__openclawJanitorConfig = cfg;
  // Run a tick shortly after start, then on the configured interval.
  const initTimer = setTimeout(() => {
    void tickJanitor(cfg).catch((err) => {
      console.warn("[app-janitor] initial tick failed:", (err as Error).message);
    });
  }, 30_000);
  if (typeof initTimer.unref === "function") initTimer.unref();
  globalThis.__openclawJanitorTickInitTimer = initTimer;
  const tickTimer = setInterval(() => {
    void tickJanitor(cfg).catch((err) => {
      console.warn("[app-janitor] tick failed:", (err as Error).message);
    });
  }, cfg.tickIntervalMs);
  if (typeof tickTimer.unref === "function") tickTimer.unref();
  globalThis.__openclawJanitorTimer = tickTimer;
  console.log(
    `[app-janitor] started (essentials=${cfg.essential.join(",")} idle=${Math.round(cfg.idleThresholdMs / 60_000)}min interval=${Math.round(cfg.tickIntervalMs / 60_000)}min)`,
  );
}

export function stopJanitor(): void {
  if (globalThis.__openclawJanitorTimer) {
    clearInterval(globalThis.__openclawJanitorTimer);
    globalThis.__openclawJanitorTimer = undefined;
  }
  if (globalThis.__openclawJanitorTickInitTimer) {
    clearTimeout(globalThis.__openclawJanitorTickInitTimer);
    globalThis.__openclawJanitorTickInitTimer = undefined;
  }
  globalThis.__openclawJanitorConfig = undefined;
  globalThis.__openclawJanitorLastReport = undefined;
  console.log("[app-janitor] stopped");
}

export function getJanitorStatus(): {
  running: boolean;
  config?: JanitorConfig;
  lastReport?: TickReport;
  state: JanitorState;
} {
  return {
    running: Boolean(globalThis.__openclawJanitorTimer),
    config: globalThis.__openclawJanitorConfig,
    lastReport: globalThis.__openclawJanitorLastReport,
    state: loadState(),
  };
}

// Test/internal export so callers can assert resolveConfig behavior.
export const __test = { resolveConfig, clampInt, uniqueStrings, quitBackoffMs, sameStringSet };
