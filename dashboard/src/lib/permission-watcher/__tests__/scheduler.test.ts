import { test, expect, describe, mock } from "bun:test";
import { readFileSync } from "node:fs";
import { PermissionScheduler } from "../scheduler";

function fakeStdout(title: string): string {
  return `tccd | "Codex" would like to access ${title}.\n`;
}

describe("PermissionScheduler", () => {
  test("does not poll until grace period elapses", async () => {
    let now = 0;
    const scan = mock(async () => fakeStdout("System Events"));
    const onDialog = mock(async () => {});
    const sched = new PermissionScheduler({
      graceMs: 10_000,
      tickMs: 1, // unused in runOnce
      maxPollMs: 60_000,
      detector: { scan },
      onDialog,
      now: () => now,
    });
    sched.startWatching("call-1", "puppet_codex");
    // Run a tick before grace elapses — must not call scan.
    now = 5_000;
    await sched.runOnce();
    expect(scan).toHaveBeenCalledTimes(0);
    expect(onDialog).toHaveBeenCalledTimes(0);

    // Run after grace — scan + onDialog called.
    now = 15_000;
    await sched.runOnce();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(onDialog).toHaveBeenCalledTimes(1);
  });

  test("stopWatching removes the entry and stops polling", async () => {
    let now = 0;
    const scan = mock(async () => "");
    const sched = new PermissionScheduler({
      graceMs: 0,
      detector: { scan },
      onDialog: async () => {},
      now: () => now,
    });
    sched.startWatching("call-2", "tool");
    expect(sched.size()).toBe(1);
    sched.stopWatching("call-2");
    expect(sched.size()).toBe(0);
    await sched.runOnce(); // no-op when entries empty
    expect(scan).toHaveBeenCalledTimes(0);
  });

  test("entry is dropped after maxPollMs back-stop expires", async () => {
    let now = 0;
    const scan = mock(async () => "");
    const sched = new PermissionScheduler({
      graceMs: 0,
      maxPollMs: 30_000,
      detector: { scan },
      onDialog: async () => {},
      now: () => now,
    });
    sched.startWatching("call-3", "tool");
    now = 31_000;
    await sched.runOnce();
    expect(sched.size()).toBe(0);
  });

  test("tick guard: a slow tick prevents a concurrent tick from running scan", async () => {
    // setInterval keeps firing during a 5min onDialog wait; without an inFlight guard, ticks pile up.
    let now = 0;
    let releaseDialog: () => void = () => {};
    const onDialog = mock(
      () =>
        new Promise<void>((resolve) => {
          releaseDialog = resolve;
        }),
    );
    const scan = mock(async () => "tccd | \"Codex\" would like to access System Events.\n");
    const sched = new PermissionScheduler({
      graceMs: 0,
      tickMs: 1,
      maxPollMs: 600_000,
      detector: { scan },
      onDialog,
      now: () => now,
    });
    sched.startWatching("call-tick", "tool");
    now = 1;
    const first = sched.runOnce();
    // Try a concurrent tick while the first is still awaiting onDialog.
    const concurrent = sched.runOnce();
    await concurrent; // returns immediately due to inFlight guard
    expect(scan).toHaveBeenCalledTimes(1);
    expect(onDialog).toHaveBeenCalledTimes(1);
    releaseDialog();
    await first;
    sched.stopWatching("call-tick");
  });

  test("[D-B2 D-16] index.handleDialog dedups click on (bundleId, target) only", () => {
    // Source-pattern check: with two different callIds delivering the same
    // (bundleId, target) dialog, only the first should reach clickButton.
    // The implementation gate uses `handledDialogs` keyed solely on
    // bundleId+target so duplicate clicks can't land on the dialog
    // underneath the first Allow.
    const SRC = readFileSync(
      new URL("../index.ts", import.meta.url),
      "utf8",
    );
    expect(SRC).toMatch(/handledDialogs\s*=\s*new Set/);
    expect(SRC).toMatch(
      /const dedupKey = `\$\{dialog\.requestingBundleId\}:\$\{dialog\.permissionTarget\}`/,
    );
    expect(SRC).toMatch(/handledDialogs\.has\(dedupKey\)/);
    expect(SRC).toMatch(/perm\.detected-skipped-duplicate-click/);
    // Forget the dialog after a window so re-prompt for the same target
    // (legitimate re-ask) is not silently dropped forever.
    expect(SRC).toMatch(/handledDialogs\.delete\(dedupKey\)/);
  });

  test("no dialog detected → onDialog not called", async () => {
    let now = 0;
    const onDialog = mock(async () => {});
    const sched = new PermissionScheduler({
      graceMs: 0,
      detector: { scan: async () => "Safari | Inbox\n" }, // no permission match
      onDialog,
      now: () => now,
    });
    sched.startWatching("call-4", "tool");
    now = 5_000;
    await sched.runOnce();
    expect(onDialog).toHaveBeenCalledTimes(0);
    sched.stopWatching("call-4");
  });
});
