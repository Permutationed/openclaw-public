import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { acquireCrossProcessLock } from "@/lib/cross-process-lock";

/** Cross-process advisory lock path for automations config read-modify-write. */
const AUTOMATIONS_LOCK_PATH = join(
  env.HOME,
  ".openclaw",
  "dashboard",
  "automations-config.lock",
);

export interface AutomationEntry {
  enabled: boolean;
  cron: string | null;
  args: Record<string, unknown>;
  /** Last run start ISO. Set by scheduler. */
  lastRunAt?: string;
  /** Last run ok flag. */
  lastRunOk?: boolean;
  /** Last error if any. */
  lastError?: string;
  /** ISO of the most-recent fire start; lets isDue skip already-running flows and detect interrupted runs across boots. */
  lastStartedAt?: string;
  /** PID of the process that wrote lastStartedAt; used to age-out stale entries. */
  lastStartedPid?: number;
  /** Per-boot UUID of the writer (pids can recycle); cleared together with lastStartedAt/Pid. */
  lastStartedBootUuid?: string;
}

export interface AutomationsConfig {
  version: 1;
  /** Default notify recipient (e.g. Telegram chat id) used when a flow's args.notify is not set. */
  defaultNotify?: { channel: string; recipient: string };
  flows: Record<string, AutomationEntry>;
}

const STATE_FILE = join(
  env.HOME,
  ".openclaw",
  "dashboard",
  "automations.json",
);

// D-112: Pin cached/mutateChain to globalThis so that under Next.js dev
// HMR (which can swap the module while another module still holds a
// reference to the previous cached object) every module instance shares
// the same in-memory state. Use accessor functions so reads/writes stay
// in sync with the global object.
type AutomationsGlobals = {
  cached: AutomationsConfig | null;
  /** [BUG_AUDIT #113] mtimeMs of STATE_FILE at the moment we cached. We
   * compare against a fresh `stat()` on each `loadAutomations` call so an
   * external editor (CLI, second dashboard process, Claude Desktop) that
   * rewrites the file becomes visible without a full process restart. */
  cachedMtimeMs: number | null;
  mutateChain: Promise<void>;
};
const G = globalThis as typeof globalThis & {
  __openclawAutomationsState?: AutomationsGlobals;
};
if (!G.__openclawAutomationsState) {
  G.__openclawAutomationsState = {
    cached: null,
    cachedMtimeMs: null,
    mutateChain: Promise.resolve(),
  };
}
const _automationsState = G.__openclawAutomationsState;

function getCached(): AutomationsConfig | null {
  return _automationsState.cached;
}
function setCached(v: AutomationsConfig | null, mtimeMs: number | null = null): void {
  _automationsState.cached = v;
  _automationsState.cachedMtimeMs = mtimeMs;
}
function getCachedMtimeMs(): number | null {
  return _automationsState.cachedMtimeMs;
}
function getMutateChain(): Promise<void> {
  return _automationsState.mutateChain;
}
function setMutateChain(p: Promise<void>): void {
  _automationsState.mutateChain = p;
}
async function withMutex<T>(fn: () => Promise<T>): Promise<T> {
  const prev = getMutateChain();
  let release!: () => void;
  const next = new Promise<void>((r) => { release = r; });
  setMutateChain(prev.then(() => next));
  try {
    await prev;
    return await fn();
  } finally {
    release();
  }
}

export async function loadAutomations(): Promise<AutomationsConfig> {
  const existing = getCached();
  // [BUG_AUDIT #113] Honor the cache only when STATE_FILE's mtime hasn't
  // moved since we read it. A CLI tool (or a second dashboard process) that
  // writes the file would otherwise be invisible to this process until
  // restart, so the scheduler would keep firing flows on stale cron
  // expressions. The stat() is cheap (~tens of microseconds) and runs once
  // per scheduler tick.
  if (existing) {
    let mtimeMs: number | null = null;
    try {
      const st = await fsp.stat(STATE_FILE);
      mtimeMs = st.mtimeMs;
    } catch {
      // stat failed (file deleted under us, EACCES, etc.) — fall through to
      // re-read so the read path's error handling kicks in.
    }
    if (mtimeMs !== null && mtimeMs === getCachedMtimeMs()) {
      return structuredClone(existing);
    }
    // Cache stale (or stat unknown); fall through to re-read.
  }
  let raw: string;
  let mtimeMs: number | null = null;
  try {
    raw = await fsp.readFile(STATE_FILE, "utf8");
    try {
      const st = await fsp.stat(STATE_FILE);
      mtimeMs = st.mtimeMs;
    } catch {
      mtimeMs = null;
    }
  } catch (err) {
    // Missing file is the legitimate first-run case.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      const empty: AutomationsConfig = { version: 1, flows: {} };
      setCached(empty);
      return structuredClone(empty);
    }
    // Other read errors (EACCES, EIO) — log loudly and treat as empty so
    // the dashboard still boots. Saves will rewrite the file.
    console.warn(
      `[automations] read failed (${(err as Error).message}); using empty config`,
    );
    const empty: AutomationsConfig = { version: 1, flows: {} };
    setCached(empty);
    return structuredClone(empty);
  }
  try {
    const parsed = JSON.parse(raw) as AutomationsConfig;
    setCached(parsed, mtimeMs);
    return structuredClone(parsed);
  } catch (err) {
    // Parse failure: file present but malformed. Back it up before any
    // future save can clobber it (BUG-A4-6 — previously a corrupt file was
    // silently replaced with an empty config and the next save erased the
    // user's flow installations forever).
    const backup = `${STATE_FILE}.corrupt-${Date.now()}`;
    try {
      await fsp.copyFile(STATE_FILE, backup);
      console.error(
        `[automations] settings.json is malformed (${(err as Error).message}); backed up to ${backup} before falling back to empty config`,
      );
    } catch (copyErr) {
      console.error(
        `[automations] could not back up corrupt file: ${(copyErr as Error).message}`,
      );
    }
    const empty: AutomationsConfig = { version: 1, flows: {} };
    setCached(empty);
    return structuredClone(empty);
  }
}

async function writeAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  // [D-6] fsync the temp file before rename. Previously `fsp.writeFile`
  // alone could leave a zero-byte automations.json on power loss between
  // write and rename, wiping every installed flow on next boot. The
  // atomic-write helper in `lib/file-lock.ts` already follows this
  // open/write/sync/close/rename pattern; we replicate it here to avoid
  // a circular import.
  const fh = await fsp.open(tmp, "w", 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.rename(tmp, path);
}

/**
 * Lock-free save — assumes the caller already holds withMutex. Used by
 * setEntry which is itself mutex-wrapped to prevent nested-mutex deadlock.
 */
async function saveAutomationsLocked(cfg: AutomationsConfig): Promise<void> {
  await fsp.mkdir(join(env.HOME, ".openclaw", "dashboard"), { recursive: true });
  await writeAtomic(STATE_FILE, JSON.stringify(cfg, null, 2));
  // [D-B1 D-15] Clone before caching so a caller that retains a reference to
  // the saved cfg can't subsequently mutate the cached singleton.
  // [BUG_AUDIT #113] Stamp the post-write mtime so subsequent reads see
  // their own write reflected as fresh-cache rather than re-reading.
  let mtimeMs: number | null = null;
  try {
    const st = await fsp.stat(STATE_FILE);
    mtimeMs = st.mtimeMs;
  } catch {
    mtimeMs = null;
  }
  setCached(structuredClone(cfg), mtimeMs);
}

/**
 * Public save — takes withMutex so direct callers (the API route) don't
 * last-writer-wins clobber a concurrent setEntry mutation. setEntry uses
 * saveAutomationsLocked internally to avoid re-acquiring the same mutex.
 */
export async function saveAutomations(cfg: AutomationsConfig): Promise<void> {
  // BUG_AUDIT #032: outer cross-process lock so a peer dashboard process's
  // write is not clobbered; inner withMutex serializes in-process callers.
  const xpRelease = await acquireCrossProcessLock(AUTOMATIONS_LOCK_PATH);
  try {
    return await withMutex(() => saveAutomationsLocked(cfg));
  } finally {
    await xpRelease();
  }
}

export async function setEntry(
  name: string,
  patch: Partial<AutomationEntry>,
): Promise<AutomationsConfig> {
  // BUG_AUDIT #032: acquire cross-process lock first so a concurrent peer
  // process's write is visible when we read inside the mutex.
  const xpRelease = await acquireCrossProcessLock(AUTOMATIONS_LOCK_PATH);
  try {
    return await withMutex(async () => {
      // Refresh from disk inside the lock so a peer process's write is not
      // clobbered. The mtime-invalidation cache in loadAutomations handles
      // this transparently — the xp lock guarantees we see the latest write
      // before we read.
      const cur = await loadAutomations();
      // Build off a clone; only commit to `cached` if save succeeds (disk-full / EROFS leaves prior state intact).
      const prior = cur.flows[name] ?? { enabled: false, cron: null, args: {} };
      const nextEntry = { ...prior, ...patch };
      const nextCfg: AutomationsConfig = {
        ...cur,
        flows: { ...cur.flows, [name]: nextEntry },
      };
      // Already inside withMutex, so use the locked variant to avoid
      // re-acquiring the same mutex (which would deadlock on the chained
      // mutateChain promise).
      await saveAutomationsLocked(nextCfg);
      return nextCfg;
    });
  } finally {
    await xpRelease();
  }
}

/**
 * [D-5] Mutate-under-lock helper. The HTTP route previously called
 * `loadAutomations()` then mutated the returned object IN PLACE (e.g.
 * `cfg.defaultNotify = ...`, `delete cfg.flows[name]`) before
 * `saveAutomations(cfg)`. Because `loadAutomations` returns the cached
 * object by reference, this raced with `setEntry`'s own clone-and-save
 * (called by the scheduler stamping lastRunAt). The HTTP write could be
 * lost when the scheduler's clone — built before the route's mutation —
 * was saved last.
 *
 * `mutateConfig` runs `mutator` against a deep clone inside `withMutex`
 * and persists the result, providing the same atomicity guarantee as
 * `setEntry`.
 */
export async function mutateConfig(
  mutator: (draft: AutomationsConfig) => void | Promise<void>,
): Promise<AutomationsConfig> {
  // BUG_AUDIT #032: outer cross-process lock before the in-process mutex.
  const xpRelease = await acquireCrossProcessLock(AUTOMATIONS_LOCK_PATH);
  try {
    return await withMutex(async () => {
      const cur = await loadAutomations();
      // Deep-clone so `mutator` can splat/delete without aliasing `cached`.
      // structuredClone is available in Node ≥17 / Bun.
      const draft = structuredClone(cur);
      await mutator(draft);
      // Already inside withMutex; call the locked variant directly so we
      // don't deadlock by re-acquiring the same non-reentrant mutex
      // (D#1 in BUG_AUDIT — the public saveAutomations() takes the mutex).
      await saveAutomationsLocked(draft);
      return draft;
    });
  } finally {
    await xpRelease();
  }
}

/**
 * [D-5] Delete a flow entry under mutex. Replaces the previous in-place
 * `delete cfg.flows[name]; await saveAutomations(cfg)` pattern.
 */
export async function removeEntry(name: string): Promise<AutomationsConfig> {
  return mutateConfig((draft) => {
    delete draft.flows[name];
  });
}

export function automationsStateFile(): string {
  return STATE_FILE;
}
