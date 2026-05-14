import { test, expect, describe } from "bun:test";
import { PermissionScheduler } from "../scheduler";
import type { WatcherEntry } from "../scheduler";
import type { DetectedDialog } from "../detector";

function makeDialog(): DetectedDialog {
  return {
    requestingApp: "Codex",
    requestingBundleId: "com.openai.Codex",
    permissionTarget: "System Events",
    dialogProcessName: "tccd",
    rawTitle: '"Codex" would like to access System Events.',
    detectedAt: new Date().toISOString(),
  };
}

describe("BUG_AUDIT #079: stopWatching aborts in-flight ask", () => {
  test("entry exposes an AbortSignal and stop() aborts it", async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveDialog: () => void = () => {};

    const onDialog = async (entry: WatcherEntry, _dialog: DetectedDialog) => {
      capturedSignal = entry.signal;
      // simulate a long-running ask
      await new Promise<void>((res) => {
        resolveDialog = res;
        if (entry.signal?.aborted) res();
        entry.signal?.addEventListener("abort", () => res(), { once: true });
      });
    };

    const scan = async () => '"Codex" would like to access System Events.\n';
    let now = 0;
    const sched = new PermissionScheduler({
      graceMs: 0,
      tickMs: 1,
      maxPollMs: 600_000,
      detector: {
        scan: async () =>
          'tccd | "Codex" would like to access System Events.\n',
      },
      onDialog,
      now: () => now,
    });

    sched.startWatching("call-abort-test", "tool");
    now = 1;

    // Start a tick (will call onDialog which blocks waiting for abort)
    const tickPromise = sched.runOnce();

    // Yield to let onDialog execute and capture the signal
    await new Promise((r) => setTimeout(r, 10));

    // Signal should have been passed but NOT yet aborted
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    // Stop the watcher — should abort the in-flight ask
    sched.stopWatching("call-abort-test");

    // Now the promise should resolve quickly (signal aborted)
    await tickPromise;

    expect(capturedSignal!.aborted).toBe(true);
    expect(sched.size()).toBe(0);
  });

  test("a new start() after stop() fires normally (tickInFlight resets)", async () => {
    let dialogCallCount = 0;

    const onDialog = async (entry: WatcherEntry, _dialog: DetectedDialog) => {
      dialogCallCount++;
      // Simulate in-flight ask that respects abort immediately
      await new Promise<void>((res) => {
        if (entry.signal?.aborted) return res();
        entry.signal?.addEventListener("abort", () => res(), { once: true });
        // Short fallback so the test doesn't hang even if signal isn't fired
        setTimeout(res, 50);
      });
    };

    let now = 0;
    const sched = new PermissionScheduler({
      graceMs: 0,
      tickMs: 1,
      maxPollMs: 600_000,
      detector: {
        scan: async () =>
          'tccd | "Codex" would like to access System Events.\n',
      },
      onDialog,
      now: () => now,
    });

    sched.startWatching("call-1b", "tool");
    now = 1;

    // Start a tick
    const firstTick = sched.runOnce();

    // Give onDialog a moment to start
    await new Promise((r) => setTimeout(r, 10));

    // Stop (aborts the in-flight ask) — tickInFlight must reset after abort
    sched.stopWatching("call-1b");
    await firstTick;

    // tickInFlight should now be false; a new tick should be able to fire
    sched.startWatching("call-2b", "tool");
    now = 2;
    const secondTick = sched.runOnce();
    await secondTick;

    expect(dialogCallCount).toBe(2);
    sched.stopWatching("call-2b");
  });
});
