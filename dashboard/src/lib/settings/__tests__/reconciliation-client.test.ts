import { test, expect, beforeEach, afterEach, mock } from "bun:test";
import {
  __resetStubStateForTests,
  fetchReconciliationStatus,
  fetchReconciliationSources,
  fetchReconciliationSettings,
  saveReconciliationSettings,
  fetchReconciliationAudit,
  runReconciliationNow,
  setReconciliationPaused,
  isReconciliationDaemonLive,
  ReconciliationLiveError,
} from "../reconciliation-client";
import type { ReconciliationSettings } from "../reconciliation-client";

const SAVED_FETCH = globalThis.fetch;
const SAVED_LIVE = process.env.RECONCILIATION_DAEMON_LIVE;
const SAVED_PUBLIC_LIVE = process.env.NEXT_PUBLIC_RECONCILIATION_DAEMON_LIVE;
const MAX_AUDIT_LIMIT = 100;

function setStub() {
  delete process.env.RECONCILIATION_DAEMON_LIVE;
  delete process.env.NEXT_PUBLIC_RECONCILIATION_DAEMON_LIVE;
}

function setLive() {
  process.env.RECONCILIATION_DAEMON_LIVE = "true";
}

function defaultSettings(): ReconciliationSettings {
  return {
    enabled: true,
    cycleIntervalMinutes: 15,
    autoCorrectConfidenceThreshold: 0.85,
    maxAutoCorrectsPerCycle: 10,
    toggles: {
      autoRescanOnNewEmail: true,
      suggestReplyTimesFromCalendar: true,
      crossCheckEmailVsHyper: true,
      crossCheckGranolaVsHyper: true,
      autoAnswerHyperQuestions: true,
      updateHyperFromEmailFacts: true,
      updateHyperFromGranolaTranscripts: true,
    },
  };
}

beforeEach(() => {
  setStub();
  __resetStubStateForTests();
});

afterEach(() => {
  globalThis.fetch = SAVED_FETCH;
  if (SAVED_LIVE === undefined) delete process.env.RECONCILIATION_DAEMON_LIVE;
  else process.env.RECONCILIATION_DAEMON_LIVE = SAVED_LIVE;
  if (SAVED_PUBLIC_LIVE === undefined)
    delete process.env.NEXT_PUBLIC_RECONCILIATION_DAEMON_LIVE;
  else process.env.NEXT_PUBLIC_RECONCILIATION_DAEMON_LIVE = SAVED_PUBLIC_LIVE;
});

// ─── Live mode detection ────────────────────────────────────────────────────

test("isReconciliationDaemonLive returns false when env unset", () => {
  expect(isReconciliationDaemonLive()).toBe(false);
});

test("isReconciliationDaemonLive returns true when RECONCILIATION_DAEMON_LIVE=true", () => {
  setLive();
  expect(isReconciliationDaemonLive()).toBe(true);
});

test("isReconciliationDaemonLive also reads NEXT_PUBLIC_RECONCILIATION_DAEMON_LIVE for browser", () => {
  process.env.NEXT_PUBLIC_RECONCILIATION_DAEMON_LIVE = "true";
  expect(isReconciliationDaemonLive()).toBe(true);
});

// ─── Reads: stub mode ───────────────────────────────────────────────────────

test("fetchReconciliationStatus returns stub envelope when env unset", async () => {
  const r = await fetchReconciliationStatus();
  expect(r.source).toBe("stub");
  expect(r.error).toBeUndefined();
  expect(r.data.running).toBe(true);
  expect(r.data.qwen.ok).toBe(true);
  expect(r.data.granola.ok).toBe(true);
});

test("fetchReconciliationSources returns stub envelope with all 6 sources", async () => {
  const r = await fetchReconciliationSources();
  expect(r.source).toBe("stub");
  expect(r.data.hyper.ok).toBeDefined();
  expect(r.data.granola.ok).toBeDefined();
  expect(r.data.qwen.ok).toBeDefined();
  expect(r.data.outlook.ok).toBeDefined();
  expect(r.data.calendar.ok).toBeDefined();
  expect(r.data.x.ok).toBeDefined();
});

test("fetchReconciliationSettings returns default stub settings", async () => {
  const r = await fetchReconciliationSettings();
  expect(r.source).toBe("stub");
  expect(r.data.enabled).toBe(true);
  expect(r.data.cycleIntervalMinutes).toBe(15);
  expect(r.data.autoCorrectConfidenceThreshold).toBe(0.85);
  expect(r.data.maxAutoCorrectsPerCycle).toBe(10);
  expect(r.data.toggles.crossCheckGranolaVsHyper).toBeDefined();
});

test("stub status nextCycleAt derives from cycleIntervalMinutes after a save", async () => {
  const before = await fetchReconciliationSettings();
  const next: ReconciliationSettings = {
    ...before.data,
    cycleIntervalMinutes: 30,
  };
  await saveReconciliationSettings(next);
  const status = await fetchReconciliationStatus();
  expect(status.data.cycleIntervalMinutes).toBe(30);
  const lastT = new Date(status.data.lastCycleAt!).getTime();
  const nextT = new Date(status.data.nextCycleAt!).getTime();
  expect(nextT - lastT).toBe(30 * 60_000);
});

test("stub status nextCycleAt is null while paused", async () => {
  await setReconciliationPaused(true);
  const status = await fetchReconciliationStatus();
  expect(status.data.paused).toBe(true);
  expect(status.data.running).toBe(false);
  expect(status.data.nextCycleAt).toBeNull();
});

// ─── Reads: live success ────────────────────────────────────────────────────

test("fetchReconciliationStatus calls /api/reconciliation/status when live", async () => {
  setLive();
  const fakeStatus = {
    running: true,
    paused: false,
    cycleIntervalMinutes: 15,
    lastCycleAt: "2026-05-04T22:30:00Z",
    nextCycleAt: "2026-05-04T22:45:00Z",
    cyclesToday: 12,
    autoCorrectsToday: 3,
    hyperQuestionsAnsweredToday: 5,
    qwen: { ok: true, model: "Qwen/Qwen2.5-72B-Instruct-AWQ" },
    granola: { ok: true, lastSyncAt: "2026-05-04T22:31:00Z" },
    outlook: { ok: true, accounts: 2 },
  };
  const fetchMock = mock(async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
    expect(url.pathname).toBe("/api/reconciliation/status");
    return new Response(JSON.stringify(fakeStatus), { status: 200 });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const r = await fetchReconciliationStatus();
  expect(r.source).toBe("live");
  expect(r.error).toBeUndefined();
  expect(r.data).toEqual(fakeStatus);
});

test("fetchReconciliationAudit forwards exact limit and since query params when live", async () => {
  setLive();
  const fetchMock = mock(async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
    expect(url.pathname).toBe("/api/reconciliation/audit");
    expect(url.searchParams.get("limit")).toBe("6");
    expect(url.searchParams.get("since")).toBe("2026-05-04T00:00:00Z");
    return new Response(JSON.stringify({ events: [] }), { status: 200 });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const r = await fetchReconciliationAudit({
    limit: 6,
    sinceISO: "2026-05-04T00:00:00Z",
  });
  expect(r.source).toBe("live");
  expect(r.data.events).toEqual([]);
});

test("setReconciliationPaused POSTs the desired paused value (idempotent contract)", async () => {
  setLive();
  const fetchMock = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
    expect(url.pathname).toBe("/api/reconciliation/pause");
    expect(init?.method).toBe("POST");
    const body = JSON.parse(init?.body as string);
    expect(body.paused).toBe(true);
    return new Response(JSON.stringify({ ok: true, paused: true }), { status: 200 });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const r = await setReconciliationPaused(true);
  expect(r.source).toBe("live");
  expect(r.data.paused).toBe(true);
});

test("runReconciliationNow returns { ok, cycleId } envelope when live", async () => {
  setLive();
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify({ ok: true, cycleId: "cyc_42" }), { status: 200 }),
  ) as unknown as typeof fetch;
  const r = await runReconciliationNow();
  expect(r.source).toBe("live");
  expect(r.data.cycleId).toBe("cyc_42");
});

// ─── Reads: live failure → stub-fallback (does NOT throw) ───────────────────

test("fetchReconciliationStatus surfaces stub-fallback with error on live failure", async () => {
  setLive();
  globalThis.fetch = mock(async () => {
    throw new Error("ECONNREFUSED");
  }) as unknown as typeof fetch;
  const r = await fetchReconciliationStatus();
  expect(r.source).toBe("stub-fallback");
  expect(r.error).toContain("ECONNREFUSED");
  expect(r.data.qwen.ok).toBe(true);
});

test("fetchReconciliationStatus surfaces stub-fallback on HTTP 500", async () => {
  setLive();
  globalThis.fetch = mock(async () =>
    new Response("oops", { status: 500 }),
  ) as unknown as typeof fetch;
  const r = await fetchReconciliationStatus();
  expect(r.source).toBe("stub-fallback");
  expect(r.error).toContain("500");
});

test("fetchReconciliationSettings surfaces stub-fallback when response missing 'settings'", async () => {
  setLive();
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify({ ok: true }), { status: 200 }),
  ) as unknown as typeof fetch;
  const r = await fetchReconciliationSettings();
  expect(r.source).toBe("stub-fallback");
  expect(r.error).toContain("settings");
});

test("fetchReconciliationSettings surfaces stub-fallback on schema mismatch", async () => {
  setLive();
  globalThis.fetch = mock(async () =>
    new Response(
      JSON.stringify({ settings: { enabled: "yes" } }),
      { status: 200 },
    ),
  ) as unknown as typeof fetch;
  const r = await fetchReconciliationSettings();
  expect(r.source).toBe("stub-fallback");
});

// ─── Mutations: live failure THROWS (no silent success) ─────────────────────

test("saveReconciliationSettings throws on HTTP 500 in live mode", async () => {
  setLive();
  globalThis.fetch = mock(async () =>
    new Response("oops", { status: 500 }),
  ) as unknown as typeof fetch;
  await expect(saveReconciliationSettings(defaultSettings())).rejects.toBeInstanceOf(
    ReconciliationLiveError,
  );
});

test("saveReconciliationSettings rejects when daemon returns ok:false", async () => {
  setLive();
  globalThis.fetch = mock(async () =>
    new Response(
      JSON.stringify({ ok: false, settings: defaultSettings() }),
      { status: 200 },
    ),
  ) as unknown as typeof fetch;
  await expect(
    saveReconciliationSettings(defaultSettings()),
  ).rejects.toBeInstanceOf(ReconciliationLiveError);
});

test("runReconciliationNow throws on live failure (does NOT fabricate cycleId)", async () => {
  setLive();
  globalThis.fetch = mock(async () => {
    throw new Error("ECONNREFUSED");
  }) as unknown as typeof fetch;
  await expect(runReconciliationNow()).rejects.toBeInstanceOf(
    ReconciliationLiveError,
  );
});

test("setReconciliationPaused throws on live failure (does NOT silently flip)", async () => {
  setLive();
  globalThis.fetch = mock(async () =>
    new Response("nope", { status: 503 }),
  ) as unknown as typeof fetch;
  await expect(setReconciliationPaused(true)).rejects.toBeInstanceOf(
    ReconciliationLiveError,
  );
});

test("saveReconciliationSettings live failure does NOT mutate stub state", async () => {
  setLive();
  globalThis.fetch = mock(async () => {
    throw new Error("ECONNREFUSED");
  }) as unknown as typeof fetch;
  const tampered = {
    ...defaultSettings(),
    autoCorrectConfidenceThreshold: 0.42,
  };
  await expect(saveReconciliationSettings(tampered)).rejects.toBeInstanceOf(
    ReconciliationLiveError,
  );
  setStub();
  const after = await fetchReconciliationSettings();
  expect(after.data.autoCorrectConfidenceThreshold).toBe(0.85);
});

// ─── Mutations: stub-mode happy path ────────────────────────────────────────

test("saveReconciliationSettings stub-mode round-trips with envelope", async () => {
  const before = await fetchReconciliationSettings();
  const next: ReconciliationSettings = {
    ...before.data,
    autoCorrectConfidenceThreshold: 0.95,
    toggles: { ...before.data.toggles, crossCheckGranolaVsHyper: false },
  };
  const saved = await saveReconciliationSettings(next);
  expect(saved.source).toBe("stub");
  expect(saved.data.autoCorrectConfidenceThreshold).toBe(0.95);
  expect(saved.data.toggles.crossCheckGranolaVsHyper).toBe(false);
  const after = await fetchReconciliationSettings();
  expect(after.data.autoCorrectConfidenceThreshold).toBe(0.95);
  expect(after.data.toggles.crossCheckGranolaVsHyper).toBe(false);
});

test("saveReconciliationSettings rejects NaN values", async () => {
  const next = { ...defaultSettings(), cycleIntervalMinutes: Number.NaN };
  await expect(saveReconciliationSettings(next)).rejects.toBeInstanceOf(
    ReconciliationLiveError,
  );
});

test("saveReconciliationSettings rejects threshold > 1 or < 0", async () => {
  await expect(
    saveReconciliationSettings({
      ...defaultSettings(),
      autoCorrectConfidenceThreshold: 1.5,
    }),
  ).rejects.toBeInstanceOf(ReconciliationLiveError);
  await expect(
    saveReconciliationSettings({
      ...defaultSettings(),
      autoCorrectConfidenceThreshold: -0.1,
    }),
  ).rejects.toBeInstanceOf(ReconciliationLiveError);
});

test("setReconciliationPaused(true) is idempotent in stub mode", async () => {
  const r1 = await setReconciliationPaused(true);
  expect(r1.data.paused).toBe(true);
  const r2 = await setReconciliationPaused(true);
  expect(r2.data.paused).toBe(true);
  const r3 = await setReconciliationPaused(false);
  expect(r3.data.paused).toBe(false);
});

test("runReconciliationNow returns stub envelope without live mode", async () => {
  const r = await runReconciliationNow();
  expect(r.source).toBe("stub");
  expect(r.data.ok).toBe(true);
  expect(typeof r.data.cycleId).toBe("string");
});

// ─── Audit limit clamping ───────────────────────────────────────────────────

test("fetchReconciliationAudit clamps limit to [1, 100]", async () => {
  const r1 = await fetchReconciliationAudit({ limit: -1 });
  expect(r1.data.events.length).toBeGreaterThanOrEqual(1);
  const r2 = await fetchReconciliationAudit({ limit: 9999 });
  expect(r2.data.events.length).toBeLessThanOrEqual(MAX_AUDIT_LIMIT);
  const r3 = await fetchReconciliationAudit({ limit: Number.NaN });
  expect(r3.data.events.length).toBe(6);
});

// ─── BUG_AUDIT #052 — toggles deep-validation ───────────────────────────────

test("BUG_AUDIT #052 — toggles with non-boolean value -> stub-fallback (was: silently accepted)", async () => {
  setLive();
  // `autoRescanOnNewEmail: "yes"` would have parsed under the old validator
  // (only checked `typeof toggles === "object"`). It must now be rejected.
  const malformed = {
    ...defaultSettings(),
    toggles: {
      ...defaultSettings().toggles,
      autoRescanOnNewEmail: "yes" as unknown as boolean,
    },
  };
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify({ settings: malformed }), { status: 200 }),
  ) as unknown as typeof fetch;
  const r = await fetchReconciliationSettings();
  expect(r.source).toBe("stub-fallback");
});

test("BUG_AUDIT #052 — toggles missing a required key -> stub-fallback", async () => {
  setLive();
  const dflt = defaultSettings();
  // Drop a required key from toggles.
  const partial = { ...dflt.toggles } as Partial<typeof dflt.toggles>;
  delete partial.crossCheckEmailVsHyper;
  const malformed = { ...dflt, toggles: partial };
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify({ settings: malformed }), { status: 200 }),
  ) as unknown as typeof fetch;
  const r = await fetchReconciliationSettings();
  expect(r.source).toBe("stub-fallback");
});

test("BUG_AUDIT #052 — toggles with numeric 1/0 (truthy/falsy) -> stub-fallback", async () => {
  setLive();
  const dflt = defaultSettings();
  const malformed = {
    ...dflt,
    toggles: {
      ...dflt.toggles,
      updateHyperFromEmailFacts: 1 as unknown as boolean,
    },
  };
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify({ settings: malformed }), { status: 200 }),
  ) as unknown as typeof fetch;
  const r = await fetchReconciliationSettings();
  expect(r.source).toBe("stub-fallback");
});

test("BUG_AUDIT #052 — fully valid settings still pass through (regression)", async () => {
  setLive();
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify({ settings: defaultSettings() }), { status: 200 }),
  ) as unknown as typeof fetch;
  const r = await fetchReconciliationSettings();
  expect(r.source).toBe("live");
  expect(r.data.toggles.autoRescanOnNewEmail).toBe(true);
});

// ─── BUG_AUDIT #132 — IPv6 SSR URL ───────────────────────────────────────

test("BUG_AUDIT #132 — formatHostPortUrl brackets bare IPv6 hosts", async () => {
  const { formatHostPortUrl } = await import("../reconciliation-client");
  // IPv4 is unchanged.
  expect(formatHostPortUrl("127.0.0.1", "18790", "/api/x")).toBe(
    "http://127.0.0.1:18790/api/x",
  );
  // hostname literal is unchanged.
  expect(formatHostPortUrl("localhost", "18790", "/api/x")).toBe(
    "http://localhost:18790/api/x",
  );
  // Bare IPv6 loopback gets wrapped.
  expect(formatHostPortUrl("::1", "18790", "/api/x")).toBe(
    "http://[::1]:18790/api/x",
  );
  // Bare IPv6 link-local gets wrapped.
  expect(formatHostPortUrl("fe80::1", "18790", "/api/x")).toBe(
    "http://[fe80::1]:18790/api/x",
  );
  // Already-bracketed IPv6 is left alone (idempotent).
  expect(formatHostPortUrl("[::1]", "18790", "/api/x")).toBe(
    "http://[::1]:18790/api/x",
  );
});

test("BUG_AUDIT #132 — formatHostPortUrl output is parseable by URL() for IPv6", async () => {
  const { formatHostPortUrl } = await import("../reconciliation-client");
  // The pre-fix shape (no brackets) makes new URL() throw on IPv6.
  // The fix's output must always parse.
  expect(() => new URL(formatHostPortUrl("::1", "18790", "/api/x"))).not.toThrow();
  expect(() => new URL(formatHostPortUrl("2001:db8::1", "18790", "/api/x"))).not.toThrow();
  // Sanity: same for IPv4 / hostname.
  expect(() => new URL(formatHostPortUrl("127.0.0.1", "18790", "/api/x"))).not.toThrow();
  expect(() => new URL(formatHostPortUrl("localhost", "18790", "/api/x"))).not.toThrow();
});
