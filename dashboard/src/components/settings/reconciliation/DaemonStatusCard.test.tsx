import { test, expect, mock } from "bun:test";
import { render, fireEvent, act, waitFor, screen } from "@testing-library/react";
import { DaemonStatusCard } from "./DaemonStatusCard";
import type {
  ReconciliationResult,
  ReconciliationStatus,
  ReconciliationSources,
  PauseResponse,
  RunNowResponse,
} from "@/lib/settings/reconciliation-client";

const NOW = new Date("2026-05-04T22:00:00Z").getTime();

function makeStatus(overrides: Partial<ReconciliationStatus> = {}): ReconciliationStatus {
  return {
    running: true,
    paused: false,
    cycleIntervalMinutes: 15,
    lastCycleAt: new Date(NOW - 13 * 60_000).toISOString(),
    nextCycleAt: new Date(NOW + 2 * 60_000).toISOString(),
    cyclesToday: 96,
    autoCorrectsToday: 13,
    hyperQuestionsAnsweredToday: 7,
    qwen: { ok: true, model: "Qwen2.5-72B-Instruct" },
    granola: {
      ok: true,
      lastSyncAt: new Date(NOW - 9 * 60_000).toISOString(),
    },
    outlook: { ok: true, accounts: 3 },
    ...overrides,
  };
}

function makeSources(overrides: Partial<ReconciliationSources> = {}): ReconciliationSources {
  return {
    hyper: { ok: true, detail: "128 memory facts · 14 open questions" },
    granola: { ok: true, detail: "312 transcripts indexed" },
    qwen: { ok: true, detail: "Lambda Labs · Qwen2.5-72B" },
    outlook: { ok: true, detail: "3 accounts" },
    calendar: { ok: true, detail: "owner@astraea.example · primary" },
    x: { ok: true, detail: "Playwright bot · session 14h" },
    ...overrides,
  };
}

function ok<T>(data: T): ReconciliationResult<T> {
  return { data, source: "stub" };
}

function fakeClient(
  overrides: Partial<{
    status: ReconciliationStatus | ReconciliationResult<ReconciliationStatus>;
    sources: ReconciliationSources | ReconciliationResult<ReconciliationSources>;
    runNow: () => Promise<ReconciliationResult<RunNowResponse>>;
    setPaused: (paused: boolean) => Promise<ReconciliationResult<PauseResponse>>;
  }> = {},
) {
  const rawStatus = overrides.status ?? makeStatus();
  const rawSources = overrides.sources ?? makeSources();
  const statusRes: ReconciliationResult<ReconciliationStatus> =
    rawStatus && "data" in (rawStatus as object)
      ? (rawStatus as ReconciliationResult<ReconciliationStatus>)
      : ok(rawStatus as ReconciliationStatus);
  const sourcesRes: ReconciliationResult<ReconciliationSources> =
    rawSources && "data" in (rawSources as object)
      ? (rawSources as ReconciliationResult<ReconciliationSources>)
      : ok(rawSources as ReconciliationSources);
  return {
    fetchStatus: mock(async () => statusRes),
    fetchSources: mock(async () => sourcesRes),
    runNow: mock(
      overrides.runNow ?? (async () => ok({ ok: true, cycleId: "cyc_99" })),
    ),
    setPaused: mock(
      overrides.setPaused ??
        (async (paused: boolean) => ok({ ok: true, paused })),
    ),
  };
}

test("DaemonStatusCard renders the card title and a 'running' status pill", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  await screen.findByText("Reconciliation daemon");
  expect(document.body.textContent?.toLowerCase()).toContain("running");
});

test("DaemonStatusCard shows 'paused' pill when status.paused is true", async () => {
  const client = fakeClient({ status: makeStatus({ paused: true, running: false }) });
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  await waitFor(() => {
    expect(document.body.textContent?.toLowerCase()).toContain("paused");
  });
});

test("DaemonStatusCard pill is 'loading' before first fetch resolves and 'stopped' for non-running daemon", async () => {
  let resolveStatus!: (r: ReconciliationResult<ReconciliationStatus>) => void;
  const pending = new Promise<ReconciliationResult<ReconciliationStatus>>(
    (res) => (resolveStatus = res),
  );
  const client = {
    fetchStatus: mock(() => pending),
    fetchSources: mock(async () => ok(makeSources())),
    runNow: mock(async () => ok<RunNowResponse>({ ok: true, cycleId: "x" })),
    setPaused: mock(async (paused: boolean) => ok<PauseResponse>({ ok: true, paused })),
  };
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  // While pending: pill says "loading"
  expect(document.body.textContent?.toLowerCase()).toContain("loading");
  // Resolve to a stopped daemon
  await act(async () => {
    resolveStatus(ok(makeStatus({ running: false, paused: false })));
  });
  await waitFor(() => {
    expect(document.body.textContent?.toLowerCase()).toContain("stopped");
  });
});

test("DaemonStatusCard renders all 5 source health rows", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  await waitFor(() => {
    for (const label of ["QWEN", "GRANOLA", "HYPER", "OUTLOOK", "CALENDAR"]) {
      expect(document.body.textContent?.toUpperCase()).toContain(label);
    }
  });
});

test("DaemonStatusCard renders all 6 scheduler stat rows", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  await waitFor(() => {
    const txt = document.body.textContent?.toUpperCase() ?? "";
    expect(txt).toContain("CYCLE INTERVAL");
    expect(txt).toContain("LAST CYCLE");
    expect(txt).toContain("NEXT CYCLE");
    expect(txt).toContain("CYCLES TODAY");
    expect(txt).toContain("AUTO-CORRECTS TODAY");
    expect(txt).toContain("HYPER QS ANSWERED");
  });
});

test("DaemonStatusCard formatRelative does NOT promote 44s into '1m ago'", async () => {
  const client = fakeClient({
    status: makeStatus({
      lastCycleAt: new Date(NOW - 44_000).toISOString(),
    }),
  });
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  await waitFor(() => {
    expect(document.body.textContent).toContain("just now");
  });
  expect(document.body.textContent).not.toContain("1m ago");
});

test("DaemonStatusCard formats lastCycleAt as relative '13m ago' text", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  await waitFor(() => {
    expect(document.body.textContent).toContain("13m ago");
  });
});

test("DaemonStatusCard formats nextCycleAt as relative 'in 2m' text", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  await waitFor(() => {
    expect(document.body.textContent).toContain("in 2m");
  });
});

test("DaemonStatusCard renders cycles, autocorrects, and Qs counts", async () => {
  const client = fakeClient({
    status: makeStatus({
      cyclesToday: 96,
      autoCorrectsToday: 13,
      hyperQuestionsAnsweredToday: 7,
    }),
  });
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  await waitFor(() => {
    const txt = document.body.textContent ?? "";
    expect(txt).toContain("96");
    expect(txt).toContain("13");
    expect(txt).toContain("7");
  });
});

test("DaemonStatusCard 'Run now' button calls client.runNow via accessible role query", async () => {
  const runNow = mock(async () => ok<RunNowResponse>({ ok: true, cycleId: "cyc_42" }));
  const client = { ...fakeClient(), runNow };
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  const runBtn = await screen.findByRole("button", { name: /run now/i });
  await act(async () => {
    fireEvent.click(runBtn);
  });
  expect(runNow).toHaveBeenCalledTimes(1);
});

test("DaemonStatusCard 'Pause daemon' button calls setPaused(true) and label flips to 'Resume daemon'", async () => {
  // Stateful fake: setPaused mutates the status returned by subsequent fetches.
  let pausedState = false;
  const fetchStatus = mock(async () =>
    ok(makeStatus({ paused: pausedState, running: !pausedState })),
  );
  const setPaused = mock(async (paused: boolean) => {
    pausedState = paused;
    return ok<PauseResponse>({ ok: true, paused });
  });
  const client = {
    ...fakeClient(),
    fetchStatus,
    setPaused,
  };
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  const pauseBtn = await screen.findByRole("button", { name: /pause daemon/i });
  await act(async () => {
    fireEvent.click(pauseBtn);
  });
  expect(setPaused).toHaveBeenCalledTimes(1);
  expect(setPaused.mock.calls[0]?.[0]).toBe(true);
  await screen.findByRole("button", { name: /resume daemon/i });
});

test("DaemonStatusCard pause button is disabled until status loads (D-DSC-3)", async () => {
  let resolveStatus!: (r: ReconciliationResult<ReconciliationStatus>) => void;
  const pending = new Promise<ReconciliationResult<ReconciliationStatus>>(
    (res) => (resolveStatus = res),
  );
  const client = {
    fetchStatus: mock(() => pending),
    fetchSources: mock(async () => ok(makeSources())),
    runNow: mock(async () => ok<RunNowResponse>({ ok: true, cycleId: "x" })),
    setPaused: mock(async (paused: boolean) => ok<PauseResponse>({ ok: true, paused })),
  };
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  const pauseBtn = await screen.findByRole("button", { name: /pause daemon/i });
  expect((pauseBtn as HTMLButtonElement).disabled).toBe(true);
  await act(async () => {
    resolveStatus(ok(makeStatus()));
  });
  await waitFor(() => expect((pauseBtn as HTMLButtonElement).disabled).toBe(false));
});

test("DaemonStatusCard run + pause cannot run concurrently (D-DSC-4)", async () => {
  let resolveRun!: (r: ReconciliationResult<RunNowResponse>) => void;
  const runNow = mock(
    () =>
      new Promise<ReconciliationResult<RunNowResponse>>((res) => (resolveRun = res)),
  );
  const setPaused = mock(async (paused: boolean) =>
    ok<PauseResponse>({ ok: true, paused }),
  );
  const client = { ...fakeClient(), runNow, setPaused };
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  const runBtn = await screen.findByRole("button", { name: /run now/i });
  const pauseBtn = await screen.findByRole("button", { name: /pause daemon/i });
  await act(async () => {
    fireEvent.click(runBtn);
  });
  // While the run is in-flight, the pause button must be disabled.
  expect((pauseBtn as HTMLButtonElement).disabled).toBe(true);
  await act(async () => {
    resolveRun(ok({ ok: true, cycleId: "cyc_done" }));
  });
});

test("DaemonStatusCard runNow failure surfaces an inline error (D-DSC-5)", async () => {
  const runNow = mock(async () => {
    throw new Error("daemon down");
  });
  const client = { ...fakeClient(), runNow };
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  const runBtn = await screen.findByRole("button", { name: /run now/i });
  await act(async () => {
    fireEvent.click(runBtn);
  });
  await waitFor(() => {
    expect(document.body.textContent).toContain("Run failed");
    expect(document.body.textContent).toContain("daemon down");
  });
});

test("DaemonStatusCard pause failure surfaces an inline error", async () => {
  const setPaused = mock(async () => {
    throw new Error("pause endpoint 503");
  });
  const client = { ...fakeClient(), setPaused };
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  const pauseBtn = await screen.findByRole("button", { name: /pause daemon/i });
  await act(async () => {
    fireEvent.click(pauseBtn);
  });
  await waitFor(() => {
    expect(document.body.textContent).toContain("Pause failed");
  });
});

test("DaemonStatusCard 'View audit log' button is hidden when handler not provided (D-DSC-8)", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  await screen.findByText("Reconciliation daemon");
  expect(screen.queryByRole("button", { name: /view audit log/i })).toBeNull();
});

test("DaemonStatusCard 'View audit log' renders and calls handler when provided", async () => {
  const onViewAuditLog = mock(() => {});
  const client = fakeClient();
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} onViewAuditLog={onViewAuditLog} />);
  });
  const btn = await screen.findByRole("button", { name: /view audit log/i });
  fireEvent.click(btn);
  expect(onViewAuditLog).toHaveBeenCalledTimes(1);
});

test("DaemonStatusCard renders qwen status as 'offline' text when qwen.ok=false", async () => {
  const client = fakeClient({
    status: makeStatus({ qwen: { ok: false, model: "Qwen2.5-72B" } }),
  });
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  await waitFor(() => {
    const cell = document.querySelector("[data-source-status='qwen']");
    expect(cell?.textContent?.toLowerCase()).toContain("offline");
  });
});

test("DaemonStatusCard polls both status AND sources after pollIntervalMs (D-DSC-12)", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} pollIntervalMs={50} />);
  });
  await waitFor(() => {
    expect(client.fetchStatus.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(client.fetchSources.mock.calls.length).toBeGreaterThanOrEqual(1);
  });
  const statusBefore = client.fetchStatus.mock.calls.length;
  const sourcesBefore = client.fetchSources.mock.calls.length;
  await new Promise((r) => setTimeout(r, 130));
  expect(client.fetchStatus.mock.calls.length).toBeGreaterThan(statusBefore);
  expect(client.fetchSources.mock.calls.length).toBeGreaterThan(sourcesBefore);
});

test("L6: DaemonStatusCard — refresh resolved after unmount does not setState (no warnings)", async () => {
  let resolveStatus!: (r: ReconciliationResult<ReconciliationStatus>) => void;
  let resolveSources!: (r: ReconciliationResult<ReconciliationSources>) => void;
  const pendingStatus = new Promise<ReconciliationResult<ReconciliationStatus>>(
    (res) => (resolveStatus = res),
  );
  const pendingSources = new Promise<ReconciliationResult<ReconciliationSources>>(
    (res) => (resolveSources = res),
  );
  const client = {
    fetchStatus: mock(() => pendingStatus),
    fetchSources: mock(() => pendingSources),
    runNow: mock(async () => ok<RunNowResponse>({ ok: true, cycleId: "x" })),
    setPaused: mock(async (paused: boolean) =>
      ok<PauseResponse>({ ok: true, paused }),
    ),
  };
  let unmountFn!: () => void;
  await act(async () => {
    const r = render(<DaemonStatusCard client={client} now={NOW} />);
    unmountFn = r.unmount;
  });
  // Unmount BEFORE resolving the in-flight refresh.
  let threw = false;
  try {
    await act(async () => {
      unmountFn();
    });
    // Now resolve — the L6 mount/generation guards should make this a no-op.
    await act(async () => {
      resolveStatus(ok(makeStatus()));
      resolveSources(ok(makeSources()));
      await new Promise((r) => setTimeout(r, 20));
    });
  } catch {
    threw = true;
  }
  expect(threw).toBe(false);
});

test("DaemonStatusCard surfaces stub-fallback degraded banner on stub-fallback source", async () => {
  const client = fakeClient({
    status: { data: makeStatus(), source: "stub-fallback", error: "ECONNREFUSED" },
  });
  await act(async () => {
    render(<DaemonStatusCard client={client} now={NOW} />);
  });
  await waitFor(() => {
    const banner = document.querySelector("[data-degraded-banner]");
    expect(banner?.textContent ?? "").toContain("DEGRADED");
    expect(banner?.textContent ?? "").toContain("ECONNREFUSED");
  });
});
