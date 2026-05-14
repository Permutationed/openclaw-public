import { startWatcher } from "@/lib/jsonl-watcher";
import { startJanitor } from "@/lib/app-janitor";
import { hydrateSecrets } from "@/lib/secrets";
import { spawnGbrain } from "@/lib/gbrain";
import { startScheduler } from "@/lib/flows/scheduler";

interface WatcherHandle {
  stop: () => void;
}

/** Test seam for swapping subsystem starters without `mock.module` (leaks under bun). */
export interface BootDeps {
  startWatcher: () => Promise<WatcherHandle>;
  startJanitor: () => void;
  startScheduler: () => void;
  hydrateSecrets: () => Promise<void>;
  runEmbedSweep: () => Promise<void>;
}

let deps: BootDeps = {
  startWatcher: () => startWatcher(),
  startJanitor: () => startJanitor(),
  startScheduler: () => {
    startScheduler();
  },
  hydrateSecrets,
  runEmbedSweep: async () => runEmbedSweep(),
};

export function __setBootDeps(next: Partial<BootDeps>): BootDeps {
  const prev = { ...deps };
  deps = { ...deps, ...next };
  return prev;
}

declare global {
  // eslint-disable-next-line no-var
  var __openclawWatcher: WatcherHandle | undefined;
  // eslint-disable-next-line no-var
  var __openclawBootPromise: Promise<void> | undefined;
  // eslint-disable-next-line no-var
  var __openclawBootOk: boolean | undefined;
  // eslint-disable-next-line no-var
  var __openclawBootError: string | undefined;
  // eslint-disable-next-line no-var
  var __openclawEmbedSweep: NodeJS.Timeout | undefined;
  // `__openclawFlowScheduler` is declared in `lib/flows/scheduler.ts` with
  // its `SchedulerHandle` shape; we only read `.stop()` from it here.
}

const EMBED_SWEEP_INTERVAL_MS = 5 * 60_000;
const EMBED_SWEEP_TIMEOUT_MS = 4 * 60_000;

let embedSweepInFlight = false;
async function runEmbedSweep(): Promise<void> {
  if (embedSweepInFlight) return;
  // [D-2] Set the flag INSIDE the try block so any sync throw before the
  // first await still routes through `finally` to clear the flag. Without
  // this, a sync throw between flag-set and try-entry leaves the flag pinned
  // true and the sweep silently never runs again.
  try {
    embedSweepInFlight = true;
    const r = await spawnGbrain(["embed", "--stale"], {
      timeoutMs: EMBED_SWEEP_TIMEOUT_MS,
    });
    if (r.code !== 0) {
      console.warn(
        "[boot] gbrain embed --stale exited",
        r.code,
        r.stderr.slice(0, 200),
      );
    }
    // Backfill typed graph edges from any newly-embedded pages.
    const links = await spawnGbrain(["extract", "links", "--source", "db"], {
      timeoutMs: EMBED_SWEEP_TIMEOUT_MS,
    });
    if (links.code !== 0) {
      console.warn(
        "[boot] gbrain extract links exited",
        links.code,
        links.stderr.slice(0, 200),
      );
    }
  } catch (err) {
    console.warn("[boot] gbrain sweep failed:", (err as Error).message);
  } finally {
    embedSweepInFlight = false;
  }
}

async function boot(): Promise<void> {
  // Concurrent boot is prevented by the `__openclawBootPromise` singleton in `ensureBoot()`.
  try {
    await deps.hydrateSecrets();
  } catch (err) {
    console.warn("[boot] secrets hydration failed:", (err as Error).message);
  }
  for (const required of ["OPENCLAW_TOKEN", "LAMBDA_API_KEY"] as const) {
    if (!process.env[required]) {
      console.warn(
        `[boot] ${required} not set in env or keychain (service openclaw-dashboard, account ${required}). Calls that need it will fail loudly at request time.`,
      );
    }
  }
  if (!globalThis.__openclawWatcher) {
    try {
      const handle = await deps.startWatcher();
      globalThis.__openclawWatcher = handle;
      console.log("[boot] watcher started");
    } catch (err) {
      console.warn("[boot] watcher failed to start:", (err as Error).message);
    }
  }
  if (!globalThis.__openclawEmbedSweep) {
    globalThis.__openclawEmbedSweep = setInterval(() => {
      void deps.runEmbedSweep();
    }, EMBED_SWEEP_INTERVAL_MS);
    if (
      typeof (globalThis.__openclawEmbedSweep as { unref?: () => void })
        .unref === "function"
    ) {
      (globalThis.__openclawEmbedSweep as { unref?: () => void }).unref?.();
    }
    console.log("[boot] gbrain embed sweep scheduled");
  }
  if (!globalThis.__openclawFlowScheduler) {
    try {
      deps.startScheduler();
      console.log("[boot] flow scheduler started");
    } catch (err) {
      console.warn("[boot] flow scheduler failed:", (err as Error).message);
    }
  }
  try {
    deps.startJanitor();
  } catch (err) {
    console.warn("[boot] app-janitor failed to start:", (err as Error).message);
  }
  // BUG_AUDIT #036/#037 (rescue follow-up): the X gate's stale-row
  // recovery helper was added but never wired into startup. Run it once
  // here so any `pending_approval` rows whose closures died in the
  // previous process get expired/recovered, and any `sending` rows that
  // never reached a terminal `sent`/`error` get reconciled.
  try {
    const { reconcileStaleXApproval } = await import("@/lib/x/gate");
    const r = await reconcileStaleXApproval();
    if (r.pendingApprovalExpired || r.sendingRecovered) {
      console.log(
        `[boot] x-gate reconcile: expired=${r.pendingApprovalExpired} recovered=${r.sendingRecovered}`,
      );
    }
  } catch (err) {
    console.warn(
      "[boot] x-gate reconcileStaleXApproval failed:",
      (err as Error).message,
    );
  }
}

function ensureBoot(): Promise<void> {
  if (!globalThis.__openclawBootPromise) {
    globalThis.__openclawBootOk = undefined;
    globalThis.__openclawBootError = undefined;
    // Keep success and failure separately so a transient boot failure doesn't
    // get swallowed into a resolved promise that ensureBooted() then trusts.
    globalThis.__openclawBootPromise = boot()
      .then(() => {
        globalThis.__openclawBootOk = true;
      })
      .catch((err) => {
        const message = (err as Error).message;
        globalThis.__openclawBootOk = false;
        globalThis.__openclawBootError = message;
        console.warn("[boot] uncaught boot error:", message);
        // Re-throw so awaiters of __openclawBootPromise see the failure.
        throw err;
      });
  }
  return globalThis.__openclawBootPromise;
}

function isBuildProcess(): boolean {
  return (
    process.env.NEXT_PHASE === "phase-production-build" ||
    process.env.npm_lifecycle_event === "build"
  );
}

// Kick off boot side effects on first import. Idempotent via the
// __openclawBootPromise singleton to survive Next.js dev hot reload.
if (!isBuildProcess()) {
  ensureBoot().catch(() => {
    /* tracked via __openclawBootError; warnings already logged */
  });
}

export async function ensureBooted(): Promise<void> {
  // Always go through ensureBoot so a re-attach after parkSubsystems() works.
  // Let boot rejections surface — callers (route handlers) wrap this in
  // their own try/catch and need to know boot actually failed so they can
  // 503 instead of running with half-booted subsystems. The previous
  // .catch swallowed the rejection, so a corrupt sqlite or missing keychain
  // looked like a clean boot to every consumer of ensureBooted.
  await ensureBoot();
}

/** True only after a successful boot. False before boot completes or after a failure. */
export function isBooted(): boolean {
  return globalThis.__openclawBootOk === true;
}

/** Last boot error message, if any. */
export function bootError(): string | undefined {
  return globalThis.__openclawBootError;
}

/** Stop boot-started subsystems and clear the boot promise so the next ensureBooted() re-attaches.
 *
 * If a boot is currently in flight, we await it before tearing down subsystems
 * so we don't race with a startWatcher / startScheduler that hasn't yet
 * persisted its handle to globalThis. Without this, the in-flight boot would
 * later set globalThis.__openclawWatcher AFTER park has cleared it, leaking
 * handles that no subsequent park can see.
 *
 * [D-1] fix: drain in-flight boot before clearing the promise.
 */
export async function parkSubsystems(): Promise<string[]> {
  // Drain any in-flight boot so its handles are visible below.
  const inFlight = globalThis.__openclawBootPromise;
  if (inFlight) {
    try {
      await inFlight;
    } catch {
      /* swallow — boot errors already logged via __openclawBootError */
    }
  }
  const actions: string[] = [];
  if (globalThis.__openclawWatcher) {
    try {
      globalThis.__openclawWatcher.stop();
      globalThis.__openclawWatcher = undefined;
      actions.push("jsonl watcher stopped");
    } catch (err) {
      actions.push(`watcher stop failed: ${(err as Error).message}`);
    }
  }
  if (globalThis.__openclawEmbedSweep) {
    // Embed sweep is a setInterval handle; previously cleared via
    // clearTimeout, which is a Node alias and worked by accident on most
    // libuv builds but is incorrect API usage and would not work under
    // alternative runtimes (Bun strict mode, Deno).
    clearInterval(globalThis.__openclawEmbedSweep);
    globalThis.__openclawEmbedSweep = undefined;
    actions.push("gbrain sweep timer cleared");
  }
  const sched = globalThis.__openclawFlowScheduler;
  if (sched) {
    try {
      sched.stop();
      actions.push("flow scheduler stopped");
    } catch (err) {
      actions.push(`scheduler stop failed: ${(err as Error).message}`);
    }
  }
  // Reset boot tracking so the next ensureBooted() re-runs boot() and
  // re-attaches the parked subsystems. Without this, ensureBooted() would
  // await an already-resolved promise and report "booted" while the
  // watcher/scheduler/janitor are dead.
  globalThis.__openclawBootPromise = undefined;
  globalThis.__openclawBootOk = undefined;
  globalThis.__openclawBootError = undefined;
  return actions;
}
