/**
 * Permission watcher — public API.
 *
 * Drivers (codex-puppet, codex-spawn, codex-headless, conductor-puppet) call
 * `startWatching(callId, toolName)` when a sub-process call begins, and
 * `stopWatching(callId)` when it returns. The scheduler stays idle for a
 * 10s grace period (most calls don't stall) and only polls for permission
 * dialogs if the call hasn't completed by then.
 *
 * Mode `off`     — never click anything, just record `perm.detected`.
 * Mode `ask`     — Telegram-ask the user; click Allow on user-allow,
 *                  Don't Allow on user-deny / timeout (5 min).
 * Mode `auto`    — auto-Allow if `requestingBundleId` is in the allowlist,
 *                  otherwise fall back to ask.
 */
import {
  readState,
  writeState,
  decideAuto,
  recordAutoGrant,
  effectiveMode,
  type PermissionState,
  type PermissionMode,
} from "./state";
import { PermissionScheduler, type WatcherEntry } from "./scheduler";
import { detectOnce, type DetectedDialog } from "./detector";
import { clickButton } from "./clicker";
import { askUser, type AskOutcome } from "./ask";
import { recordPermissionDecision } from "./audit";

export type { PermissionState, PermissionMode, AutomationAccess } from "./state";

/**
 * [BUG_AUDIT #022] A dialog target descriptor used by findPermissionDialog.
 */
export interface DialogTarget {
  title: string;
  processName: string;
}

/**
 * [BUG_AUDIT #022] Match a dialog window by AXTitle regex rather than
 * blindly selecting `targets[0]`.
 *
 * The original clicker used `window 1` (effectively index 0). If the process
 * opened a new window between detect and click, we would click the wrong one.
 * This helper returns the FIRST entry whose `title` matches `titleRegex`, or
 * null if no entry matches.
 *
 * AppleScript callers should derive the window title from the returned entry
 * to pass `window whose name is "..."` (or equivalent) instead of relying on
 * window ordering.
 */
export function findPermissionDialog(
  targets: DialogTarget[],
  titleRegex: RegExp,
): DialogTarget | null {
  for (const t of targets) {
    if (titleRegex.test(t.title)) return t;
  }
  return null;
}

/**
 * Injectable deps for autoAllowDialog — lets tests verify re-detect behaviour
 * without touching the real AppleScript layer. [BUG_AUDIT #021]
 */
export interface AutoAllowDeps {
  detect: () => Promise<DetectedDialog | null>;
  click: (processName: string, button: "Allow") => Promise<import("./clicker").ClickResult>;
}

/**
 * [BUG_AUDIT #021] Re-detect the dialog BEFORE clicking Allow in auto mode.
 *
 * The auto-allow path previously clicked the originally-detected dialog
 * without re-checking the screen. If the dialog disappeared (dismissed by
 * another process) or was replaced by a different prompt between detect and
 * click we would click the wrong target.
 *
 * This helper: re-calls `detect()` → if the result is null OR the identity
 * (processName + bundleId + target) does not match the originally observed
 * dialog, bail without clicking.
 */
export async function autoAllowDialog(
  original: DetectedDialog,
  deps: AutoAllowDeps,
): Promise<{ clicked: boolean; reason: string }> {
  let current: DetectedDialog | null = null;
  try {
    current = await deps.detect();
  } catch {
    current = null;
  }
  if (
    current === null ||
    current.dialogProcessName !== original.dialogProcessName ||
    current.requestingBundleId !== original.requestingBundleId ||
    current.permissionTarget !== original.permissionTarget
  ) {
    return { clicked: false, reason: "dialog identity changed or vanished before auto-click" };
  }
  await deps.click(original.dialogProcessName, "Allow");
  return { clicked: true, reason: "ok" };
}

interface WatcherContext {
  /** Latest known state — re-read at decision time so user toggles take effect. */
  readState: () => PermissionState;
  writeState: (s: PermissionState) => void;
}

const ctx: WatcherContext = {
  readState: () => readState(),
  writeState: (s) => writeState(s),
};

const seenCalls = new Set<string>();
/**
 * [D-B2 D-16] Dialog-level dedup keyed on (bundleId, target) only.
 *
 * Previously dedup was keyed by `${callId}:${bundleId}:${target}`, so two
 * concurrent Codex calls each got their own entry — when the same OS-level
 * permission dialog appeared, BOTH entries' `handleDialog` would proceed to
 * `clickButton(dialog.dialogProcessName, "Allow")`. The first click
 * dismisses the dialog; the second hits whatever modal is now in front
 * (frequently a different app's permission prompt or an unrelated app
 * window's button-1), causing data destruction.
 *
 * Multi-delivery to all active entries is still intentional (so the
 * audit log records every callId that observed the dialog), but only the
 * FIRST entry to reach this gate performs the actual click. Subsequent
 * entries record `perm.detected-skipped-duplicate-click` and return.
 */
const handledDialogs = new Set<string>();
/**
 * track which callIds are currently being watched. When the
 * caller invokes `stopWatching(callId)` the scheduler entry is removed,
 * but an already in-flight `askUser()` had no cancellation hook, so a
 * delayed Telegram ALLOW would still click "Allow" on whatever permission
 * dialog was on screen at that moment — possibly an unrelated one.
 */
const activeAsks = new Set<string>();

const scheduler = new PermissionScheduler({
  onDialog: handleDialog,
});

async function handleDialog(entry: WatcherEntry, dialog: DetectedDialog): Promise<void> {
  const dialogKey = `${entry.callId}:${dialog.requestingBundleId}:${dialog.permissionTarget}`;
  if (seenCalls.has(dialogKey)) return;
  seenCalls.add(dialogKey);

  const state = ctx.readState();
  recordPermissionDecision({ decision: "perm.detected", dialog });

  const mode = effectiveMode(state);
  if (mode === "off") return;

  // [D-B2 D-16] Dialog-level dedup: only the FIRST entry to reach the
  // click/ask gate may interact with the OS-level dialog. Without this,
  // two concurrent callIds both hit `clickButton(..., "Allow")` separated
  // by ~200ms — the second click lands on whatever modal is in front
  // (potentially destroying state). Subsequent entries skip with an audit
  // record so operators can correlate which calls saw the same dialog.
  const dedupKey = `${dialog.requestingBundleId}:${dialog.permissionTarget}`;
  if (handledDialogs.has(dedupKey)) {
    recordPermissionDecision({
      decision: "perm.detected-skipped-duplicate-click",
      dialog,
      meta: { callId: entry.callId, dedupKey },
    });
    return;
  }
  handledDialogs.add(dedupKey);
  // Forget the key after a short window so a re-prompt for the same target
  // (legitimate case: user denied earlier and Codex re-asked) is handled.
  setTimeout(() => handledDialogs.delete(dedupKey), 30_000).unref?.();

  if (mode === "auto") {
    const verdict = decideAuto(state, dialog.requestingBundleId);
    if (verdict.allow) {
      // [BUG_AUDIT #021] Re-detect dialog before clicking; bail if it
      // vanished or a different prompt replaced it.
      const { clicked, reason } = await autoAllowDialog(dialog, {
        detect: () => detectOnce(),
        click: (proc, btn) => clickButton(proc, btn),
      });
      if (!clicked) {
        recordPermissionDecision({
          decision: "perm.stale-decision",
          dialog,
          meta: { outcome: "auto-allow-aborted", reason },
        });
        return;
      }
      const recorded = recordAutoGrant(state);
      ctx.writeState(recorded.state);
      recordPermissionDecision({
        decision: "perm.auto-allow",
        dialog,
        meta: { anomalyTripped: recorded.tripped },
      });
      if (recorded.tripped) {
        recordPermissionDecision({
          decision: "perm.anomaly-brake-tripped",
          dialog,
          what: "auto-allow rate >3 in 60s — auto disabled for 1h",
        });
      }
      return;
    }
    // Auto-mode + bundle not allow-listed → fall through to ask.
  }

  activeAsks.add(entry.callId);
  let outcome: AskOutcome;
  try {
    // [BUG_AUDIT #079] Pass the entry's AbortSignal so stopWatching() can
    // cancel the in-flight ask and allow tickInFlight to reset.
    outcome = await askUser({
      callId: entry.callId,
      requestingApp: dialog.requestingApp,
      permissionTarget: dialog.permissionTarget,
    }, { signal: entry.signal });
  } finally {
    activeAsks.delete(entry.callId);
  }

  // if the watch entry was stopped (e.g., the underlying Codex
  // call already returned/timed out), the permission dialog has likely
  // moved on too. Don't blindly click — log a stale-decision event and
  // bail out so we don't approve an unrelated dialog.
  if (!scheduler.isWatching(entry.callId)) {
    recordPermissionDecision({
      decision: "perm.stale-decision",
      dialog,
      meta: { outcome, reason: "watch entry stopped before user replied" },
    });
    return;
  }

  // [BUG_AUDIT #029] Re-detect the dialog before clicking. The user's
  // approval/denial may have arrived seconds (or minutes) after we first
  // observed the dialog — by now the OS might be showing a *different*
  // permission prompt (different bundle id, different target, different
  // process owning window 1). Without this re-check, a delayed Telegram
  // ALLOW could click "Allow" on whatever modal happens to be focused.
  let currentDialog: DetectedDialog | null = null;
  try {
    currentDialog = await detectOnce();
  } catch {
    currentDialog = null;
  }
  const dialogStillMatches =
    currentDialog !== null &&
    currentDialog.dialogProcessName === dialog.dialogProcessName &&
    currentDialog.requestingBundleId === dialog.requestingBundleId &&
    currentDialog.permissionTarget === dialog.permissionTarget;
  if (!dialogStillMatches) {
    recordPermissionDecision({
      decision: "perm.stale-decision",
      dialog,
      meta: {
        outcome,
        reason: "dialog identity changed between ask and click",
        observedNow: currentDialog
          ? {
              dialogProcessName: currentDialog.dialogProcessName,
              requestingBundleId: currentDialog.requestingBundleId,
              permissionTarget: currentDialog.permissionTarget,
            }
          : null,
      },
    });
    return;
  }

  if (outcome === "user-allow") {
    const click = await clickButton(dialog.dialogProcessName, "Allow");
    recordPermissionDecision({
      decision: "perm.user-allow",
      dialog,
      meta: { click },
    });
  } else if (outcome === "user-deny") {
    const click = await clickButton(dialog.dialogProcessName, "Don't Allow");
    recordPermissionDecision({
      decision: "perm.user-deny",
      dialog,
      meta: { click },
    });
  } else {
    const click = await clickButton(dialog.dialogProcessName, "Don't Allow");
    recordPermissionDecision({
      decision: "perm.timeout-deny",
      dialog,
      meta: { click },
    });
  }
}

export function startWatching(callId: string, toolName: string): void {
  scheduler.startWatching(callId, toolName);
}

export function stopWatching(callId: string): void {
  scheduler.stopWatching(callId);
}

export function getStatus(): {
  state: PermissionState;
  watching: number;
  effectiveMode: PermissionMode;
} {
  const state = ctx.readState();
  return {
    state,
    watching: scheduler.size(),
    effectiveMode: effectiveMode(state),
  };
}

export function setMode(mode: PermissionMode): PermissionState {
  const state = ctx.readState();
  const next = { ...state, mode };
  ctx.writeState(next);
  return next;
}

export function setAllowlist(list: string[]): PermissionState {
  const state = ctx.readState();
  const next = { ...state, allowlist: list.filter((s) => typeof s === "string") };
  ctx.writeState(next);
  return next;
}

/**
 * [BUG_AUDIT #023] Injectable permission check helper.
 *
 * `detectOnce` catches ALL scan errors and returns null — so the old
 * `runProbe` implementation saw a successful null return even when
 * Automation was denied (error -1743), causing runProbe to report
 * "granted" when access was actually denied.
 *
 * `checkPermission` accepts a `probe()` that THROWS on scan failure (rather
 * than swallowing the error), allowing us to distinguish:
 *   - probe resolves → "granted" / "denied" as reported
 *   - probe throws   → "unknown" (could not determine; do NOT assume granted)
 */
export interface CheckPermissionDeps {
  probe: () => Promise<"granted" | "denied">;
}

export async function checkPermission(
  deps: CheckPermissionDeps,
): Promise<"granted" | "denied" | "unknown"> {
  try {
    return await deps.probe();
  } catch {
    return "unknown";
  }
}

/**
 * One-shot probe of macOS Automation access ("System Events"). On error
 * -1743 the dashboard process doesn't have the right TCC entry and
 * AX-clicking will fail silently — surface the bad state in the UI instead.
 */
export async function runProbe(): Promise<{ access: "granted" | "denied" | "unknown"; reason?: string }> {
  // [BUG_AUDIT #023] Use a probe that THROWS on scan failure rather than
  // detectOnce (which catches all errors and returns null, masking denials).
  const probeResult = await checkPermission({
    probe: async () => {
      // Run the scan in throw-mode: don't catch, let errors propagate so
      // checkPermission can distinguish "no dialog" (fine → granted) from
      // "scan error" (Automation denied → unknown).
      const scan = async (): Promise<string> => {
        const { execFile } = await import("node:child_process");
        const { promisify } = await import("node:util");
        const execFileAsync = promisify(execFile);
        const PROBE_SCRIPT = `osascript -e 'tell application "System Events" to count processes'`;
        const { stdout } = await execFileAsync("/bin/sh", ["-c", PROBE_SCRIPT], {
          timeout: 4000,
        });
        return stdout;
      };
      await scan(); // throws on Automation denial (error -1743)
      return "granted";
    },
  });

  const state = ctx.readState();
  if (probeResult === "granted") {
    ctx.writeState({ ...state, automationAccess: "granted" });
    return { access: "granted" };
  }
  if (probeResult === "denied") {
    ctx.writeState({ ...state, automationAccess: "denied" });
    return { access: "denied" };
  }
  // unknown — could not determine access; leave automationAccess unchanged
  // so the UI shows "unknown" rather than falsely claiming "granted".
  return { access: "unknown", reason: "probe scan failed — Automation access may be denied" };
}

/**
 * Test seam — replace the persistence layer (used by unit tests so they
 * don't write to ~/.openclaw).
 */
export function __setContext(next: WatcherContext): WatcherContext {
  const prev = { ...ctx };
  Object.assign(ctx, next);
  return prev;
}
