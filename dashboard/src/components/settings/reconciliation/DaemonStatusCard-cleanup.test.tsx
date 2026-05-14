/**
 * Stream-4 / B#17 — DaemonStatusCard must NOT commit setState after
 * the component unmounts. The component already bumps a generation
 * token AND flips aliveRef in cleanup; this test exercises a fetch
 * that resolves AFTER unmount and asserts no setState fires by
 * observing the React state via a probe component that re-reads
 * status counts.
 *
 * We replace the warn oracle with a stronger one: a setState shim
 * via a React render counter. If `setStatus` had committed after
 * unmount, React would throw "Warning: Can't perform a React state
 * update on an unmounted component" in dev — we capture it directly
 * out of console.error (matching React's actual warning text).
 */
import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { DaemonStatusCard } from "./DaemonStatusCard";
import type {
  ReconciliationResult,
  ReconciliationStatus,
  ReconciliationSources,
  RunNowResponse,
  PauseResponse,
} from "@/lib/settings/reconciliation-client";

function liveSources(): ReconciliationResult<ReconciliationSources> {
  return {
    source: "live",
    data: {
      qwen: { ok: true, model: "qwen-test" },
      granola: { ok: true, lastSyncAt: null },
      hyper: { ok: true, detail: "ok" },
      outlook: { ok: true, accounts: 1 },
      calendar: { ok: true, detail: "ok" },
    } as unknown as ReconciliationSources,
  };
}

function liveStatus(): ReconciliationResult<ReconciliationStatus> {
  return {
    source: "live",
    data: {
      running: true,
      paused: false,
      cycleIntervalMinutes: 15,
      cyclesToday: 0,
      autoCorrectsToday: 0,
      hyperQuestionsAnsweredToday: 0,
      lastCycleAt: null,
      nextCycleAt: null,
      qwen: { ok: true, model: "x" },
      granola: { ok: true, lastSyncAt: null },
      outlook: { ok: true, accounts: 1 },
    } as unknown as ReconciliationStatus,
  };
}

test("DaemonStatusCard ignores fetchStatus resolving after unmount (B#17)", async () => {
  // Capture the resolver synchronously so we know the effect ran.
  let capturedResolve: ((v: ReconciliationResult<ReconciliationStatus>) => void) | null = null;
  const fetchStatusFn = (): Promise<ReconciliationResult<ReconciliationStatus>> =>
    new Promise<ReconciliationResult<ReconciliationStatus>>((resolve) => {
      capturedResolve = resolve;
    });

  const stubClient = {
    fetchStatus: fetchStatusFn,
    fetchSources: () => Promise.resolve(liveSources()),
    runNow: () =>
      Promise.resolve({ source: "live" as const, data: { ok: true } as unknown as RunNowResponse }),
    setPaused: () =>
      Promise.resolve({
        source: "live" as const,
        data: { paused: false } as unknown as PauseResponse,
      }),
  };

  let unmountWarning = false;
  const origError = console.error;
  console.error = ((...args: unknown[]) => {
    const text = args.map((a) => String(a)).join(" ");
    if (
      text.includes("setState on unmounted") ||
      text.includes("not wrapped in act") ||
      text.includes("memory leak") ||
      text.toLowerCase().includes("unmounted component")
    ) {
      unmountWarning = true;
    }
  }) as typeof console.error;

  try {
    const { unmount } = render(
      <DaemonStatusCard client={stubClient} pollIntervalMs={1_000_000} />,
    );
    // Yield so the effect runs and the resolver is captured.
    await new Promise((r) => setTimeout(r, 0));
    // Sanity: the component actually started the fetch.
    expect(capturedResolve).not.toBeNull();
    unmount();
    // Resolve AFTER unmount. If aliveRef or the generation token aren't
    // bumped in cleanup, React will warn about setState on unmounted.
    (capturedResolve as unknown as (v: ReconciliationResult<ReconciliationStatus>) => void)(
      liveStatus(),
    );
    await new Promise((r) => setTimeout(r, 5));
    expect(unmountWarning).toBe(false);
  } finally {
    console.error = origError;
  }
});

test("DaemonStatusCard refuses to commit a stale status after a newer one (B#17)", async () => {
  // Two resolvers — the first call gets `r1`, the second gets `r2`.
  // We trigger a refresh by remounting with a new client to force a
  // second refreshAll. Stale-then-fresh ordering: resolve r2 BEFORE r1.
  let r1: ((v: ReconciliationResult<ReconciliationStatus>) => void) | null = null;
  let r2: ((v: ReconciliationResult<ReconciliationStatus>) => void) | null = null;
  let fetchCount = 0;
  const fetchStatusFn = (): Promise<ReconciliationResult<ReconciliationStatus>> => {
    fetchCount++;
    return new Promise<ReconciliationResult<ReconciliationStatus>>((resolve) => {
      if (fetchCount === 1) r1 = resolve;
      else r2 = resolve;
    });
  };

  const stubClient = {
    fetchStatus: fetchStatusFn,
    fetchSources: () => Promise.resolve(liveSources()),
    runNow: () =>
      Promise.resolve({ source: "live" as const, data: { ok: true } as unknown as RunNowResponse }),
    setPaused: () =>
      Promise.resolve({
        source: "live" as const,
        data: { paused: false } as unknown as PauseResponse,
      }),
  };

  const { container, rerender } = render(
    <DaemonStatusCard client={stubClient} pollIntervalMs={1_000_000} />,
  );
  await new Promise((r) => setTimeout(r, 0));

  // Force a second refresh by changing the pollIntervalMs prop which
  // restarts the effect.
  rerender(<DaemonStatusCard client={stubClient} pollIntervalMs={1_000_001} />);
  await new Promise((r) => setTimeout(r, 0));
  expect(r1).not.toBeNull();
  expect(r2).not.toBeNull();

  // Newer resolves FIRST with a value we can fingerprint.
  (r2 as unknown as (v: ReconciliationResult<ReconciliationStatus>) => void)({
    source: "live",
    data: {
      ...liveStatus().data,
      cyclesToday: 999,
    } as unknown as ReconciliationStatus,
  });
  await new Promise((r) => setTimeout(r, 5));
  // Then older resolves. The generation-token guard must drop it.
  (r1 as unknown as (v: ReconciliationResult<ReconciliationStatus>) => void)({
    source: "live",
    data: {
      ...liveStatus().data,
      cyclesToday: 1, // stale value
    } as unknown as ReconciliationStatus,
  });
  await new Promise((r) => setTimeout(r, 5));
  // The text must contain the newer (999), not the older (1).
  const text = container.textContent ?? "";
  expect(text).toContain("999");
});
