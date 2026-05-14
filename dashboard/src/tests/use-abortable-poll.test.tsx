import { test, expect, describe } from "bun:test";
import * as React from "react";
import { render, act } from "@testing-library/react";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";

function flush(ms = 0): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("useAbortablePoll", () => {
  test("fires the fetcher once on mount and forwards seq=1", async () => {
    const calls: number[] = [];
    function Probe() {
      useAbortablePoll<string>({
        fetcher: async () => "ok",
        onSuccess: (_v, seq) => calls.push(seq),
      });
      return null;
    }
    await act(async () => {
      render(<Probe />);
      await flush(5);
    });
    expect(calls).toEqual([1]);
  });

  test("intervalMs > 0 fires the fetcher repeatedly", async () => {
    let fetcherCount = 0;
    let successCount = 0;
    function Probe() {
      useAbortablePoll<string>({
        fetcher: async () => {
          fetcherCount += 1;
          return "v";
        },
        intervalMs: 15,
        pauseWhenHidden: false,
        onSuccess: () => {
          successCount += 1;
        },
      });
      return null;
    }
    const r = render(<Probe />);
    await act(async () => {
      await flush(120); // mount call + several interval ticks
    });
    r.unmount();
    // Allow at least 2 (mount + 1 tick); guard against flakiness.
    expect(fetcherCount).toBeGreaterThanOrEqual(2);
    expect(successCount).toBeGreaterThanOrEqual(2);
  });

  test("aborts the in-flight signal on unmount", async () => {
    let observedSignal: AbortSignal | null = null;
    let resolveLater: (() => void) | null = null;
    let onSuccessHits = 0;
    function Probe() {
      useAbortablePoll<string>({
        fetcher: async (signal) => {
          observedSignal = signal;
          await new Promise<void>((res) => {
            resolveLater = res;
            signal.addEventListener("abort", () => res());
          });
          if (signal.aborted) {
            const err = new Error("aborted");
            err.name = "AbortError";
            throw err;
          }
          return "late";
        },
        onSuccess: () => {
          onSuccessHits += 1;
        },
      });
      return null;
    }
    let unmount: () => void = () => {};
    await act(async () => {
      const r = render(<Probe />);
      unmount = r.unmount;
      await flush(5);
    });
    expect(observedSignal).toBeTruthy();
    expect(observedSignal!.aborted).toBe(false);
    unmount();
    expect(observedSignal!.aborted).toBe(true);
    // Drain pending microtasks; the late onSuccess must NOT fire.
    if (resolveLater) (resolveLater as () => void)();
    await flush(10);
    expect(onSuccessHits).toBe(0);
  });

  test("changing deps re-runs the fetcher with the new value", async () => {
    const seen: string[] = [];
    function Probe({ k }: { k: string }) {
      useAbortablePoll<string>({
        fetcher: async () => k,
        deps: [k],
        onSuccess: (v) => seen.push(v),
      });
      return null;
    }
    let rerender: (ui: React.ReactElement) => void = () => {};
    await act(async () => {
      const r = render(<Probe k="a" />);
      rerender = r.rerender;
      await flush(5);
    });
    await act(async () => {
      rerender(<Probe k="b" />);
      await flush(5);
    });
    expect(seen).toEqual(["a", "b"]);
  });

  test("AbortError thrown by the fetcher is silently swallowed", async () => {
    const errors: Error[] = [];
    function Probe() {
      useAbortablePoll<string>({
        fetcher: async () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        },
        onSuccess: () => {},
        onError: (e) => errors.push(e),
      });
      return null;
    }
    await act(async () => {
      render(<Probe />);
      await flush(5);
    });
    expect(errors.length).toBe(0);
  });

  test("non-AbortError reaches onError", async () => {
    const errors: string[] = [];
    function Probe() {
      useAbortablePoll<string>({
        fetcher: async () => {
          throw new Error("boom");
        },
        onSuccess: () => {},
        onError: (e) => errors.push(e.message),
      });
      return null;
    }
    await act(async () => {
      render(<Probe />);
      await flush(5);
    });
    expect(errors).toEqual(["boom"]);
  });

  test("doubles delay after each consecutive failure, caps at 5min", async () => {
    // BUG_AUDIT #059: capped exponential backoff on consecutive failures.
    // Use a small base intervalMs so we can observe several backoff doublings
    // (1×, 2×, 4×, 8×, 16×) without test timeouts. With intervalMs=50, the
    // 5-minute cap is well out of the way: 50 * 2^5 = 1600ms ≪ 300_000ms.
    const scheduled: number[] = [];
    function Probe() {
      useAbortablePoll<string>({
        fetcher: async () => {
          throw new Error("always-fails");
        },
        intervalMs: 50,
        pauseWhenHidden: false,
        onSuccess: () => {},
        onError: () => {},
        onScheduleNext: (ms) => {
          scheduled.push(ms);
        },
      });
      return null;
    }
    // Render OUTSIDE act so the recurring setTimeout chain isn't held by
    // React's batched effects flush; mirrors the existing
    // "intervalMs > 0 fires the fetcher repeatedly" test in this file.
    const r = render(<Probe />);
    await act(async () => {
      // Total budget: 50 + 100 + 200 + 400 + 800 = 1550ms of expected backoff
      // ticks, plus a generous tail to be sure we observed the 5th schedule.
      await flush(1700);
    });
    r.unmount();
    // The hook schedules a next tick after every fetch (success or failure).
    // After 5 consecutive failures we expect the first five scheduled delays
    // to be exactly the geometric progression: 50, 100, 200, 400, 800.
    expect(scheduled.length).toBeGreaterThanOrEqual(5);
    expect(scheduled.slice(0, 5)).toEqual([50, 100, 200, 400, 800]);
  });

  test("resets to base interval after one success", async () => {
    // BUG_AUDIT #059: a single success after a streak of failures must reset
    // the backoff counter so the next scheduled delay returns to intervalMs.
    let attempts = 0;
    const scheduled: number[] = [];
    function Probe() {
      useAbortablePoll<string>({
        fetcher: async () => {
          attempts += 1;
          if (attempts <= 3) throw new Error("transient");
          return "ok";
        },
        intervalMs: 50,
        pauseWhenHidden: false,
        onSuccess: () => {},
        onError: () => {},
        onScheduleNext: (ms) => {
          scheduled.push(ms);
        },
      });
      return null;
    }
    const r = render(<Probe />);
    await act(async () => {
      // 3 failures backoff: 50 + 100 + 200 + 400 = 750ms before the 4th
      // attempt fires (which succeeds). Give it plenty of headroom.
      await flush(1200);
    });
    r.unmount();
    // After failure #1 → schedule 50, failure #2 → 100, failure #3 → 200,
    // SUCCESS #4 → schedule reset back to base (50). Sequence prefix:
    expect(scheduled.length).toBeGreaterThanOrEqual(4);
    expect(scheduled.slice(0, 4)).toEqual([50, 100, 200, 50]);
  });

  test("seq is monotonic and onSuccess only sees the freshest seq", async () => {
    const observed: Array<{ value: string; seq: number }> = [];
    let resolveSlow: ((v: string) => void) | null = null;
    let firstCall = true;
    function Probe() {
      const { refresh } = useAbortablePoll<string>({
        fetcher: async () => {
          if (firstCall) {
            firstCall = false;
            return await new Promise<string>((res) => {
              resolveSlow = res;
            });
          }
          return "fast";
        },
        onSuccess: (value, seq) => observed.push({ value, seq }),
      });
      // Trigger a second refresh shortly after mount so two calls are in flight.
      React.useEffect(() => {
        const id = setTimeout(() => {
          void refresh();
        }, 5);
        return () => clearTimeout(id);
      }, [refresh]);
      return null;
    }
    const r = render(<Probe />);
    await act(async () => {
      await flush(25);
    });
    // The first (slow) call was aborted by the second; resolve it now and ensure
    // its late response is discarded. Only seq=2 ("fast") should land.
    if (resolveSlow) (resolveSlow as (v: string) => void)("slow-late");
    await act(async () => {
      await flush(15);
    });
    r.unmount();
    expect(observed.length).toBe(1);
    expect(observed[0].value).toBe("fast");
    expect(observed[0].seq).toBe(2);
  });
});
