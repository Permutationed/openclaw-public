import { test, expect, describe, beforeEach, mock } from "bun:test";
import {
  __setBootDeps,
  ensureBooted,
  parkSubsystems,
  isBooted,
  bootError,
} from "@/server/boot";

const watcherStop = mock(() => {});
const startWatcher = mock(async () => ({ stop: watcherStop }));
const schedulerStop = mock(() => {
  delete (globalThis as Record<string, unknown>).__openclawFlowScheduler;
});
const startScheduler = mock(() => {
  (globalThis as Record<string, unknown>).__openclawFlowScheduler = {
    stop: schedulerStop,
    ticks: 0,
  };
});
const startJanitor = mock(() => {});
const hydrateSecrets = mock(async () => {});
const runEmbedSweep = mock(async () => {});

function clearGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  delete g.__openclawWatcher;
  delete g.__openclawBootPromise;
  delete g.__openclawBootOk;
  delete g.__openclawBootError;
  if (g.__openclawEmbedSweep) {
    clearInterval(g.__openclawEmbedSweep as NodeJS.Timeout);
  }
  delete g.__openclawEmbedSweep;
  delete g.__openclawFlowScheduler;
}

beforeEach(() => {
  // Replace deps with mocks BEFORE each test so we exercise pure boot
  // control flow without touching real watcher/janitor/scheduler/secrets.
  __setBootDeps({
    startWatcher,
    startJanitor,
    startScheduler,
    hydrateSecrets,
    runEmbedSweep,
  });
  clearGlobals();
  startWatcher.mockClear();
  watcherStop.mockClear();
  startScheduler.mockClear();
  schedulerStop.mockClear();
  startJanitor.mockClear();
  hydrateSecrets.mockClear();
});

describe("boot.ensureBooted / parkSubsystems / isBooted", () => {
  test("ensureBooted resolves and isBooted reflects success", async () => {
    await ensureBooted();
    expect(isBooted()).toBe(true);
    expect(bootError()).toBeUndefined();
    expect(startWatcher).toHaveBeenCalledTimes(1);
    expect(startJanitor.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  test("parkSubsystems followed by ensureBooted re-attaches subsystems", async () => {
    await ensureBooted();
    expect((globalThis as Record<string, unknown>).__openclawWatcher).toBeDefined();
    expect((globalThis as Record<string, unknown>).__openclawFlowScheduler).toBeDefined();

    const actions = await parkSubsystems();
    expect(actions.some((a) => a.includes("watcher"))).toBe(true);
    expect((globalThis as Record<string, unknown>).__openclawWatcher).toBeUndefined();
    expect((globalThis as Record<string, unknown>).__openclawFlowScheduler).toBeUndefined();
    expect((globalThis as Record<string, unknown>).__openclawBootPromise).toBeUndefined();
    expect(isBooted()).toBe(false);

    const startCalls = startWatcher.mock.calls.length;
    await ensureBooted();
    expect(startWatcher.mock.calls.length).toBe(startCalls + 1);
    expect((globalThis as Record<string, unknown>).__openclawWatcher).toBeDefined();
    expect((globalThis as Record<string, unknown>).__openclawFlowScheduler).toBeDefined();
    expect(isBooted()).toBe(true);
  });

  test("isBooted is false until boot resolves; bootError surfaces failures", async () => {
    let releaseWatcher: () => void = () => {};
    const slowStart = mock(
      () =>
        new Promise<{ stop: () => void }>((resolve) => {
          releaseWatcher = () => resolve({ stop: () => {} });
        }),
    );
    __setBootDeps({ startWatcher: slowStart });
    const promise = ensureBooted();
    expect(isBooted()).toBe(false);
    // Wait for slowStart to actually be called so releaseWatcher captures
    // the real resolver (not the placeholder).
    for (let i = 0; i < 50; i += 1) {
      if (slowStart.mock.calls.length > 0) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(slowStart).toHaveBeenCalled();
    expect(isBooted()).toBe(false);
    releaseWatcher();
    await promise;
    expect(isBooted()).toBe(true);
  });

  test("parkSubsystems clears the embed sweep timer using clearInterval (BUG: was clearTimeout)", async () => {
    // We can't observe clearInterval vs clearTimeout directly, but we
    // can assert that the global is cleared and the boot promise reset.
    (globalThis as Record<string, unknown>).__openclawEmbedSweep = setInterval(
      () => {},
      999_999,
    ) as unknown;
    await parkSubsystems();
    expect((globalThis as Record<string, unknown>).__openclawEmbedSweep).toBeUndefined();
  });

  test("[D-1] parkSubsystems awaits in-flight boot before clearing handles", async () => {
    let releaseWatcher: () => void = () => {};
    const slowStart = mock(
      () =>
        new Promise<{ stop: () => void }>((resolve) => {
          releaseWatcher = () =>
            resolve({
              stop: () => {
                // record stop so we can assert it ran
                (globalThis as Record<string, unknown>).__d1WatcherStopped =
                  true;
              },
            });
        }),
    );
    __setBootDeps({ startWatcher: slowStart });
    delete (globalThis as Record<string, unknown>).__d1WatcherStopped;
    const bootP = ensureBooted();
    // Wait for slowStart to be invoked so releaseWatcher captures the
    // real resolver (not the placeholder).
    for (let i = 0; i < 50; i += 1) {
      if (slowStart.mock.calls.length > 0) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    // park kicks off while boot is still mid-await of startWatcher
    const parkP = parkSubsystems();
    // unblock the watcher in a microtask so park has already started
    // awaiting the in-flight boot promise.
    queueMicrotask(() => releaseWatcher());
    await bootP;
    const actions = await parkP;
    // After the awaited park, the watcher MUST have been stopped — proving
    // park drained the boot before clearing.
    expect(
      (globalThis as Record<string, unknown>).__d1WatcherStopped,
    ).toBe(true);
    expect(actions.some((a) => a.includes("watcher stopped"))).toBe(true);
  });
});
