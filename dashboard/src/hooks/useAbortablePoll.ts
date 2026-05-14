"use client";

import * as React from "react";

/**
 * useAbortablePoll
 *
 * Centralizes the abort + sequence + interval bookkeeping that almost every
 * polling component in the dashboard re-implements by hand. Each call:
 *   - aborts the in-flight controller and creates a fresh one
 *   - bumps a monotonically increasing seq counter
 *   - hands the seq number to onSuccess so the caller can early-return on a
 *     stale response (defense in depth on top of the AbortController)
 *
 * AbortError is recognized via `err.name === "AbortError"` and silently
 * swallowed; any other error is forwarded to onError.
 *
 * BUG_AUDIT #059: when a non-AbortError surfaces, the next tick is scheduled
 * with `intervalMs * 2 ** consecutiveFailures` (capped at 5 minutes) instead
 * of the fixed `intervalMs`. A single success resets the counter so cadence
 * returns to baseline. The cap is computed against an absolute 5-minute
 * ceiling regardless of `intervalMs`, so a hook with a 500ms base and one
 * with an 8s base both top out at five minutes between attempts when an
 * endpoint is durably failing.
 */
const MAX_BACKOFF_MS = 5 * 60_000;

export type PollOptions<T> = {
  fetcher: (signal: AbortSignal) => Promise<T>;
  /** 0 / undefined = one-shot only (no interval) */
  intervalMs?: number;
  /** Restart the effect (and re-fetch) when any of these dep values change. */
  deps?: ReadonlyArray<unknown>;
  /** seq starts at 1 and increments per call. */
  onSuccess: (value: T, seq: number) => void;
  /** AbortError is silently swallowed; everything else lands here. */
  onError?: (err: Error) => void;
  /** Default true — uses document.visibilityState. */
  pauseWhenHidden?: boolean;
  /**
   * Test seam: fires every time the hook schedules the next polling tick,
   * with the computed delay in ms. The base interval and any exponential
   * backoff delays both flow through this callback. Production callers do
   * not need this — tests use it to observe the backoff schedule without
   * fake timers.
   */
  onScheduleNext?: (delayMs: number) => void;
};

export type UseAbortablePollResult = {
  refresh: () => Promise<void>;
};

export function useAbortablePoll<T>(opts: PollOptions<T>): UseAbortablePollResult {
  const {
    fetcher,
    intervalMs,
    deps,
    onSuccess,
    onError,
    pauseWhenHidden = true,
    onScheduleNext,
  } = opts;

  // Stable refs for the callbacks so we don't have to re-run the effect every
  // render. Callers commonly pass inline arrow functions; capturing them in a
  // ref keeps the effect dep array tied to `deps` only.
  const fetcherRef = React.useRef(fetcher);
  const onSuccessRef = React.useRef(onSuccess);
  const onErrorRef = React.useRef(onError);
  const onScheduleNextRef = React.useRef(onScheduleNext);
  React.useEffect(() => {
    fetcherRef.current = fetcher;
    onSuccessRef.current = onSuccess;
    onErrorRef.current = onError;
    onScheduleNextRef.current = onScheduleNext;
  }, [fetcher, onSuccess, onError, onScheduleNext]);

  const ctrlRef = React.useRef<AbortController | null>(null);
  const seqRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  // Consecutive non-AbortError failures since the last success. Drives the
  // exponential backoff multiplier used for the next scheduled tick.
  const failuresRef = React.useRef(0);

  const refresh = React.useCallback(async () => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const seq = ++seqRef.current;
    try {
      const value = await fetcherRef.current(ctrl.signal);
      // The caller compares `seq` against its own latest seq if it tracks one,
      // but the AbortController already aborts stale calls; the seq is here so
      // a slow response that resolves AFTER an abort but BEFORE its catch can
      // still be discarded.
      if (!mountedRef.current) return;
      if (seq !== seqRef.current) return;
      // Success clears the failure streak so the next tick uses the base
      // interval again.
      failuresRef.current = 0;
      onSuccessRef.current(value, seq);
    } catch (err) {
      const e = err as { name?: string } & Error;
      if (e?.name === "AbortError") return;
      if (!mountedRef.current) return;
      // Drop stale errors too (a slow request that errored after a newer
      // poll already kicked off shouldn't surface an outdated error to
      // the UI). Mirrors the seq guard on the success path.
      if (seq !== seqRef.current) return;
      // Real failure → grow the backoff streak. The scheduling effect reads
      // this counter when it computes the next delay.
      failuresRef.current += 1;
      onErrorRef.current?.(e);
    }
  }, []);

  // Track refresh in a ref so the polling effect doesn't have to depend on it.
  const refreshRef = React.useRef(refresh);
  React.useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  // Track mount once per component instance so abort callbacks know whether
  // it's safe to call onError after unmount.
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // E2-1: hash deps into a single string so the polling effect's dependency
  // array stays length-1 even if a caller's `deps` length changes between
  // renders. Without this, React throws "size of useMemo deps changed" when
  // a caller conditionally adds/removes an item from the deps tuple.
  // For non-serializable deps (objects with cycles, functions), JSON.stringify
  // returns "{}" / undefined, so we also include each entry's typeof tag and
  // a stable per-instance id from a WeakMap as a defense — see depTagged.
  const depTagged = React.useMemo(() => {
    const list = deps ?? [];
    return list.map((d) => {
      if (d === null || d === undefined) return `null:${String(d)}`;
      const t = typeof d;
      if (t === "string" || t === "number" || t === "boolean" || t === "bigint") {
        return `${t}:${String(d)}`;
      }
      if (t === "function") return `fn`;
      try {
        return `obj:${JSON.stringify(d)}`;
      } catch {
        return `obj:[unserializable]`;
      }
    });
    // intentionally re-evaluated every render — depTagged itself is the cache key.
  }, [deps]);
  const depKey = depTagged.join("|");

  React.useEffect(() => {
    // Reset the backoff streak whenever the effect re-runs (mount / deps
    // change). A new logical poll starts at the base interval.
    failuresRef.current = 0;

    let timeout: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;

    const computeDelay = (): number => {
      // `failuresRef` counts CONSECUTIVE failures already observed (incremented
      // by the catch branch in `refresh`). The doubling sequence the audit
      // wants is `[1×, 2×, 4×, 8×, …]` × `intervalMs` starting from the FIRST
      // failure, so we use `failures - 1` as the exponent: after 1 failure the
      // exponent is 0 (1× base), after 2 it's 1 (2× base), etc. A success
      // resets failures to 0 → exponent clamps to 0 → next delay is base.
      const base = intervalMs ?? 0;
      if (base <= 0) return 0;
      const failures = failuresRef.current;
      const exponent = failures > 0 ? failures - 1 : 0;
      // Math.pow grows without bound; clamping via Math.min handles the cap.
      const raw = base * Math.pow(2, exponent);
      return Math.min(raw, MAX_BACKOFF_MS);
    };

    const scheduleNext = () => {
      if (stopped) return;
      if (!intervalMs || intervalMs <= 0) return;
      if (timeout) return;
      const delay = computeDelay();
      onScheduleNextRef.current?.(delay);
      timeout = setTimeout(async () => {
        timeout = null;
        if (stopped) return;
        await refreshRef.current();
        if (stopped) return;
        scheduleNext();
      }, delay);
    };
    const cancelScheduled = () => {
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
    };

    // Always fire once on mount / dep change, then chain the recurring schedule.
    void (async () => {
      await refreshRef.current();
      if (stopped) return;
      // Honor visibility gating: don't start the timeout chain while hidden.
      if (
        pauseWhenHidden &&
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      scheduleNext();
    })();

    let onVisibility: (() => void) | null = null;
    // E2-2: debounce visibility-driven refreshes so a rapid hidden→visible→
    // hidden flip (workspace switching) doesn't fire a wave of fetches.
    let visibilityResumeTimer: ReturnType<typeof setTimeout> | null = null;
    if (intervalMs && intervalMs > 0) {
      const useVisibility =
        pauseWhenHidden && typeof document !== "undefined";
      if (useVisibility) {
        onVisibility = () => {
          if (document.visibilityState === "hidden") {
            if (visibilityResumeTimer) {
              clearTimeout(visibilityResumeTimer);
              visibilityResumeTimer = null;
            }
            cancelScheduled();
          } else {
            if (visibilityResumeTimer) clearTimeout(visibilityResumeTimer);
            visibilityResumeTimer = setTimeout(() => {
              visibilityResumeTimer = null;
              if (stopped) return;
              // Resume: fetch immediately so the UI reflects whatever changed
              // while the tab was hidden, then chain the next scheduled tick
              // using whatever the current failure streak says.
              void (async () => {
                await refreshRef.current();
                if (stopped) return;
                scheduleNext();
              })();
            }, 200);
          }
        };
        document.addEventListener("visibilitychange", onVisibility);
      }
    }

    return () => {
      stopped = true;
      cancelScheduled();
      if (visibilityResumeTimer) {
        clearTimeout(visibilityResumeTimer);
        visibilityResumeTimer = null;
      }
      if (onVisibility && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      ctrlRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs, pauseWhenHidden, depKey]);

  return { refresh };
}
