/**
 * Typed client for the reconciliation daemon API (Stream E owns the routes).
 *
 * Three modes per call:
 *   - "stub":          live mode is off; deterministic offline-demo data.
 *   - "live":          live mode is on and the daemon answered.
 *   - "stub-fallback": live mode is on but the daemon failed (down, 5xx,
 *                      malformed body). Reads degrade to stub data so the UI
 *                      still renders, but the response carries `error` so the
 *                      panel can surface a degraded banner.
 *
 * Mutations (saveSettings / runNow / setPaused) NEVER fall back silently —
 * they throw `ReconciliationLiveError` when live mode is on and the daemon
 * fails, so the caller MUST decide whether to show an error or retry. Stub
 * mode mutations succeed against module-local state.
 *
 * Runtime notes:
 *   - `RECONCILIATION_DAEMON_LIVE` (server) and `NEXT_PUBLIC_RECONCILIATION_DAEMON_LIVE`
 *     (browser, inlined at build time per Next.js convention) gate live mode.
 *     The browser flag is build-time only; flipping it after bundling has no
 *     effect on the client bundle. Tests can still flip the server flag via
 *     `process.env`.
 *   - All live HTTP calls have an 8-second AbortController timeout.
 *   - Live URLs are absolute on the Node/Next server runtime so SSR-callers
 *     don't trip over `fetch("/api/...")`; the fallback stays browser-safe
 *     because this module is also imported by client components.
 */

const API_BASE = "/api/reconciliation";
const LIVE_TIMEOUT_MS = 8000;
const MIN_AUDIT_LIMIT = 1;
const MAX_AUDIT_LIMIT = 100;

// ─── Types ──────────────────────────────────────────────────────────────────

export type ReconciliationStatus = {
  running: boolean;
  paused: boolean;
  cycleIntervalMinutes: number;
  lastCycleAt: string | null;
  nextCycleAt: string | null;
  cyclesToday: number;
  autoCorrectsToday: number;
  hyperQuestionsAnsweredToday: number;
  qwen: { ok: boolean; model: string };
  granola: { ok: boolean; lastSyncAt: string | null };
  outlook: { ok: boolean; accounts: number };
};

export type SourceStatus = {
  ok: boolean;
  detail?: string;
};

export type ReconciliationSources = {
  hyper: SourceStatus;
  granola: SourceStatus;
  qwen: SourceStatus;
  outlook: SourceStatus;
  calendar: SourceStatus;
  x: SourceStatus;
};

export interface ReconciliationSettings {
  enabled: boolean;
  cycleIntervalMinutes: number;
  autoCorrectConfidenceThreshold: number;
  maxAutoCorrectsPerCycle: number;
  toggles: {
    autoRescanOnNewEmail: boolean;
    suggestReplyTimesFromCalendar: boolean;
    crossCheckEmailVsHyper: boolean;
    crossCheckGranolaVsHyper: boolean;
    autoAnswerHyperQuestions: boolean;
    updateHyperFromEmailFacts: boolean;
    updateHyperFromGranolaTranscripts: boolean;
  };
}

export type ReconciliationAuditEvent = {
  id: string;
  timestamp: string;
  actor: string;
  actionType: string;
  description: string;
  confidence?: number;
};

export type ReconciliationAuditResponse = {
  events: ReconciliationAuditEvent[];
};

export type RunNowResponse = { ok: boolean; cycleId: string };
export type PauseResponse = { ok: boolean; paused: boolean };
export type SaveSettingsResponse = { ok: boolean; settings: ReconciliationSettings };

// ─── Result envelope (D-CLI-2/3, D-XXC-2) ───────────────────────────────────

export type ReconciliationResultSource = "live" | "stub" | "stub-fallback";

export type ReconciliationResult<T> = {
  data: T;
  source: ReconciliationResultSource;
  /** Present iff source === "stub-fallback". Caller can surface a banner. */
  error?: string;
};

export class ReconciliationLiveError extends Error {
  readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "ReconciliationLiveError";
    this.cause = cause;
  }
}

// ─── Live mode detection ────────────────────────────────────────────────────

export function isReconciliationDaemonLive(): boolean {
  return (
    process.env.RECONCILIATION_DAEMON_LIVE === "true" ||
    process.env.NEXT_PUBLIC_RECONCILIATION_DAEMON_LIVE === "true"
  );
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Polyfill-safe deep clone of plain JSON-shaped objects. */
function deepClone<T>(value: T): T {
  if (typeof globalThis.structuredClone === "function") {
    return globalThis.structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Normalize an unknown thrown value to a human-readable message. */
function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/**
 * Resolve to absolute on Node/Next server runtime; relative in browser.
 *
 * D#14: default to the dashboard's configured production port (18790) instead
 * of hardcoding Next's dev port (3000). Do not import `env.ts` here: this
 * module is shared with client components, and `env.ts` pulls Node-only
 * modules into the browser bundle under webpack dev.
 */
function resolveUrl(path: string): string {
  if (typeof window !== "undefined") return path;
  // D#14: process.env.PORT wins for explicit override semantics, then
  // fall back to the dashboard's default port instead of Next's legacy
  // 3000. We do NOT import `env.ts` here — it pulls Node-only modules
  // into the client bundle. Use process.env directly with a literal
  // fallback so this stays browser-safe.
  const port = process.env.PORT ?? "18790";
  const host = process.env.HOST ?? process.env.BIND ?? "127.0.0.1";
  return formatHostPortUrl(host, port, path);
}

/**
 * BUG_AUDIT #132 — IPv6-safe URL construction.
 *
 * The previous shape `http://${host}:${port}${path}` produced
 * `http://::1:18790/...` for IPv6 hosts, which `new URL()` cannot parse.
 * IPv6 hosts must be wrapped in square brackets per RFC 3986 §3.2.2 (e.g.
 * `http://[::1]:18790/...`). We detect the literal by the presence of a
 * `:` that's not already bracketed.
 *
 * Exported for tests.
 */
export function formatHostPortUrl(host: string, port: string, path: string): string {
  const isBare = !host.startsWith("[");
  const looksIpv6 = host.includes(":");
  const formattedHost = isBare && looksIpv6 ? `[${host}]` : host;
  return `http://${formattedHost}:${port}${path}`;
}

function clampAuditLimit(limit: number | undefined): number {
  const n = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : 6;
  return Math.max(MIN_AUDIT_LIMIT, Math.min(MAX_AUDIT_LIMIT, n));
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * BUG_AUDIT #052 — keep this list in sync with `ReconciliationSettings.toggles`
 * above. Listed here so `validateSettings` can require every key is present
 * AND boolean. Previously the validator only checked that `toggles` was an
 * object; a server response like `{ toggles: { autoRescanOnNewEmail: "yes" } }`
 * would parse, then a downstream `if (settings.toggles.autoRescanOnNewEmail)`
 * branch would silently take the truthy path on every non-boolean value.
 */
export const RECONCILIATION_TOGGLE_KEYS = [
  "autoRescanOnNewEmail",
  "suggestReplyTimesFromCalendar",
  "crossCheckEmailVsHyper",
  "crossCheckGranolaVsHyper",
  "autoAnswerHyperQuestions",
  "updateHyperFromEmailFacts",
  "updateHyperFromGranolaTranscripts",
] as const satisfies ReadonlyArray<keyof ReconciliationSettings["toggles"]>;

/** Throws ReconciliationLiveError if `s` is not a valid ReconciliationSettings. */
function validateSettings(s: unknown): ReconciliationSettings {
  if (!s || typeof s !== "object") {
    throw new ReconciliationLiveError("settings response missing or not an object");
  }
  const obj = s as Record<string, unknown>;
  if (
    typeof obj.enabled !== "boolean" ||
    !isFiniteNumber(obj.cycleIntervalMinutes) ||
    !isFiniteNumber(obj.autoCorrectConfidenceThreshold) ||
    !isFiniteNumber(obj.maxAutoCorrectsPerCycle) ||
    !obj.toggles ||
    typeof obj.toggles !== "object"
  ) {
    throw new ReconciliationLiveError("settings response failed schema check");
  }
  // BUG_AUDIT #052 — verify every required toggle key is present and boolean.
  const toggles = obj.toggles as Record<string, unknown>;
  for (const key of RECONCILIATION_TOGGLE_KEYS) {
    if (typeof toggles[key] !== "boolean") {
      throw new ReconciliationLiveError(
        `settings response toggles.${key} missing or not a boolean (got ${typeof toggles[key]})`,
      );
    }
  }
  return obj as unknown as ReconciliationSettings;
}

function validateStatus(s: unknown): ReconciliationStatus {
  if (!s || typeof s !== "object") {
    throw new ReconciliationLiveError("status response missing or not an object");
  }
  const obj = s as Record<string, unknown>;
  if (
    typeof obj.running !== "boolean" ||
    typeof obj.paused !== "boolean" ||
    !isFiniteNumber(obj.cycleIntervalMinutes) ||
    !obj.qwen ||
    typeof obj.qwen !== "object" ||
    !obj.granola ||
    typeof obj.granola !== "object" ||
    !obj.outlook ||
    typeof obj.outlook !== "object"
  ) {
    throw new ReconciliationLiveError("status response failed schema check");
  }
  return obj as unknown as ReconciliationStatus;
}

function validateSources(s: unknown): ReconciliationSources {
  if (!s || typeof s !== "object") {
    throw new ReconciliationLiveError("sources response missing or not an object");
  }
  const obj = s as Record<string, unknown>;
  for (const key of ["hyper", "granola", "qwen", "outlook", "calendar", "x"]) {
    const v = obj[key];
    if (!v || typeof v !== "object" || typeof (v as { ok?: unknown }).ok !== "boolean") {
      throw new ReconciliationLiveError(
        `sources response missing or malformed source "${key}"`,
      );
    }
  }
  return obj as unknown as ReconciliationSources;
}

function validateAuditResponse(s: unknown): ReconciliationAuditResponse {
  if (!s || typeof s !== "object" || !Array.isArray((s as { events?: unknown }).events)) {
    throw new ReconciliationLiveError("audit response missing or malformed events array");
  }
  return s as unknown as ReconciliationAuditResponse;
}

function validateSettingsBeforeSave(next: ReconciliationSettings): void {
  if (!isFiniteNumber(next.cycleIntervalMinutes) || next.cycleIntervalMinutes <= 0) {
    throw new ReconciliationLiveError("cycleIntervalMinutes must be a positive finite number");
  }
  if (
    !isFiniteNumber(next.autoCorrectConfidenceThreshold) ||
    next.autoCorrectConfidenceThreshold < 0 ||
    next.autoCorrectConfidenceThreshold > 1
  ) {
    throw new ReconciliationLiveError(
      "autoCorrectConfidenceThreshold must be a finite number in [0, 1]",
    );
  }
  if (!isFiniteNumber(next.maxAutoCorrectsPerCycle) || next.maxAutoCorrectsPerCycle < 0) {
    throw new ReconciliationLiveError(
      "maxAutoCorrectsPerCycle must be a non-negative finite number",
    );
  }
}

// ─── In-memory stub state (per-process; intentional for stub demo) ──────────

const DEFAULT_STUB_SETTINGS: ReconciliationSettings = {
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

type StubState = {
  settings: ReconciliationSettings;
  paused: boolean;
  lastCycleAt: number;
};

const STUB_STATE: StubState = {
  settings: deepClone(DEFAULT_STUB_SETTINGS),
  paused: false,
  lastCycleAt: Date.now() - 4 * 60_000,
};

function stubStatus(): ReconciliationStatus {
  const interval = STUB_STATE.settings.cycleIntervalMinutes;
  const next = STUB_STATE.lastCycleAt + interval * 60_000;
  return {
    running: !STUB_STATE.paused,
    paused: STUB_STATE.paused,
    cycleIntervalMinutes: interval,
    lastCycleAt: new Date(STUB_STATE.lastCycleAt).toISOString(),
    nextCycleAt: STUB_STATE.paused ? null : new Date(next).toISOString(),
    cyclesToday: 12,
    autoCorrectsToday: 3,
    hyperQuestionsAnsweredToday: 5,
    qwen: { ok: true, model: "Qwen/Qwen2.5-72B-Instruct-AWQ" },
    granola: {
      ok: true,
      lastSyncAt: new Date(Date.now() - 9 * 60_000).toISOString(),
    },
    outlook: { ok: true, accounts: 2 },
  };
}

function stubSources(): ReconciliationSources {
  return {
    hyper: { ok: true, detail: "Connected · 487 documents · last sync 2m ago" },
    granola: { ok: true, detail: "Local SQLite · 142 transcripts indexed" },
    qwen: { ok: true, detail: "Lambda Labs · Qwen2.5-72B · 24/7 active" },
    outlook: { ok: true, detail: "2 accounts · AppleScript sender" },
    calendar: { ok: true, detail: "Google · primary calendar synced" },
    x: { ok: true, detail: "Playwright profile · 1 mention/day cap" },
  };
}

function stubAudit(limit: number): ReconciliationAuditResponse {
  const now = Date.now();
  const events: ReconciliationAuditEvent[] = [
    {
      id: "evt_1",
      timestamp: new Date(now - 4 * 60_000).toISOString(),
      actor: "daemon",
      actionType: "/correct",
      description:
        "Hyper had 'Stephen joined full-time' — email thread says 'considering 2-3 month temp'",
      confidence: 0.93,
    },
    {
      id: "evt_2",
      timestamp: new Date(now - 19 * 60_000).toISOString(),
      actor: "daemon",
      actionType: "answered",
      description:
        "Q: 'When did Bob join?' → 'Apr 23, 12 hrs/week part-time' (from Granola transcript)",
      confidence: 0.97,
    },
    {
      id: "evt_3",
      timestamp: new Date(now - 34 * 60_000).toISOString(),
      actor: "daemon",
      actionType: "/correct",
      description:
        "Removed stale 'merge freeze ends Friday' — calendar shows freeze extended to next Tue",
      confidence: 0.88,
    },
    {
      id: "evt_4",
      timestamp: new Date(now - 49 * 60_000).toISOString(),
      actor: "daemon",
      actionType: "answered",
      description:
        "Q: 'Who owns ADaM rollout?' → 'Alice + Bob pair on it' (from May 1 huddle)",
      confidence: 0.91,
    },
    {
      id: "evt_5",
      timestamp: new Date(now - 64 * 60_000).toISOString(),
      actor: "daemon",
      actionType: "/correct",
      description:
        "Updated 'the operator location: Stanford' → 'Los Angeles' (resolved from email signature)",
      confidence: 0.99,
    },
    {
      id: "evt_6",
      timestamp: new Date(now - 79 * 60_000).toISOString(),
      actor: "daemon",
      actionType: "answered",
      description:
        "Q: 'Astraea entity name?' → 'Omni Strategies, Inc.' (from incorporation email)",
      confidence: 0.95,
    },
  ];
  return { events: events.slice(0, limit) };
}

// ─── Live HTTP helpers ──────────────────────────────────────────────────────

async function liveJson<T>(
  path: string,
  init: RequestInit | undefined,
  validator: (s: unknown) => T,
  externalSignal?: AbortSignal,
): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LIVE_TIMEOUT_MS);
  // Bridge the caller's signal into our local controller so either source
  // (timeout OR caller cancellation, e.g. component unmount) cancels the
  // outbound fetch.
  const onExternalAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  let res: Response;
  try {
    try {
      res = await fetch(resolveUrl(path), {
        ...init,
        signal: ctrl.signal,
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...(init?.headers ?? {}),
        },
      });
    } catch (err) {
      throw new ReconciliationLiveError(
        `reconciliation API ${path} request failed: ${describeError(err)}`,
        err,
      );
    }
    if (!res.ok) {
      throw new ReconciliationLiveError(
        `reconciliation API ${path} returned ${res.status}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch (err) {
      throw new ReconciliationLiveError(
        `reconciliation API ${path} returned non-JSON body`,
        err,
      );
    }
    try {
      return validator(parsed);
    } catch (err) {
      if (err instanceof ReconciliationLiveError) throw err;
      throw new ReconciliationLiveError(describeError(err), err);
    }
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

// ─── Public API ─────────────────────────────────────────────────────────────

export async function fetchReconciliationStatus(
  signal?: AbortSignal,
): Promise<ReconciliationResult<ReconciliationStatus>> {
  if (!isReconciliationDaemonLive()) {
    return { data: stubStatus(), source: "stub" };
  }
  try {
    const data = await liveJson(
      `${API_BASE}/status`,
      undefined,
      validateStatus,
      signal,
    );
    return { data, source: "live" };
  } catch (err) {
    return {
      data: stubStatus(),
      source: "stub-fallback",
      error: describeError(err),
    };
  }
}

export async function fetchReconciliationSources(
  signal?: AbortSignal,
): Promise<ReconciliationResult<ReconciliationSources>> {
  if (!isReconciliationDaemonLive()) {
    return { data: stubSources(), source: "stub" };
  }
  try {
    const data = await liveJson(
      `${API_BASE}/sources`,
      undefined,
      validateSources,
      signal,
    );
    return { data, source: "live" };
  } catch (err) {
    return {
      data: stubSources(),
      source: "stub-fallback",
      error: describeError(err),
    };
  }
}

export async function fetchReconciliationSettings(): Promise<
  ReconciliationResult<ReconciliationSettings>
> {
  if (!isReconciliationDaemonLive()) {
    return { data: deepClone(STUB_STATE.settings), source: "stub" };
  }
  try {
    const wrapped = await liveJson(
      `${API_BASE}/settings`,
      undefined,
      (s: unknown) => {
        if (!s || typeof s !== "object" || !("settings" in (s as object))) {
          throw new ReconciliationLiveError(
            "settings response missing 'settings' field",
          );
        }
        return validateSettings((s as { settings: unknown }).settings);
      },
    );
    return { data: wrapped, source: "live" };
  } catch (err) {
    return {
      data: deepClone(STUB_STATE.settings),
      source: "stub-fallback",
      error: describeError(err),
    };
  }
}

export async function saveReconciliationSettings(
  next: ReconciliationSettings,
): Promise<ReconciliationResult<ReconciliationSettings>> {
  validateSettingsBeforeSave(next);
  if (!isReconciliationDaemonLive()) {
    STUB_STATE.settings = deepClone(next);
    return { data: deepClone(STUB_STATE.settings), source: "stub" };
  }
  // Mutations throw on live failure — caller MUST decide whether to retry or
  // surface an error. Do NOT mutate stub state from this catch path; that
  // would let stale failed-write payloads contaminate later reads.
  const wrapped = await liveJson<SaveSettingsResponse>(
    `${API_BASE}/settings`,
    {
      method: "POST",
      body: JSON.stringify(next),
    },
    (s: unknown) => {
      if (!s || typeof s !== "object" || !("settings" in (s as object))) {
        throw new ReconciliationLiveError(
          "save settings response missing 'settings' field",
        );
      }
      const settings = validateSettings((s as { settings: unknown }).settings);
      const ok = (s as { ok?: unknown }).ok === true;
      return { ok, settings };
    },
  );
  if (!wrapped.ok) {
    throw new ReconciliationLiveError("daemon rejected settings save (ok=false)");
  }
  return { data: wrapped.settings, source: "live" };
}

export async function fetchReconciliationAudit(opts?: {
  limit?: number;
  sinceISO?: string;
}): Promise<ReconciliationResult<ReconciliationAuditResponse>> {
  const limit = clampAuditLimit(opts?.limit);
  if (!isReconciliationDaemonLive()) {
    return { data: stubAudit(limit), source: "stub" };
  }
  const params = new URLSearchParams();
  params.set("limit", String(limit));
  if (opts?.sinceISO) params.set("since", opts.sinceISO);
  try {
    const data = await liveJson(
      `${API_BASE}/audit?${params.toString()}`,
      undefined,
      validateAuditResponse,
    );
    return { data, source: "live" };
  } catch (err) {
    return {
      data: stubAudit(limit),
      source: "stub-fallback",
      error: describeError(err),
    };
  }
}

export async function runReconciliationNow(): Promise<
  ReconciliationResult<RunNowResponse>
> {
  if (!isReconciliationDaemonLive()) {
    return {
      data: { ok: true, cycleId: `stub_${Date.now()}` },
      source: "stub",
    };
  }
  // Mutation: throws on failure rather than fabricating success.
  const data = await liveJson<RunNowResponse>(
    `${API_BASE}/run`,
    { method: "POST" },
    (s: unknown) => {
      if (!s || typeof s !== "object" || typeof (s as { cycleId?: unknown }).cycleId !== "string") {
        throw new ReconciliationLiveError("run response missing cycleId");
      }
      const ok = (s as { ok?: unknown }).ok === true;
      return { ok, cycleId: (s as { cycleId: string }).cycleId };
    },
  );
  if (!data.ok) {
    throw new ReconciliationLiveError("daemon refused to run cycle (ok=false)");
  }
  return { data, source: "live" };
}

export async function setReconciliationPaused(
  paused: boolean,
): Promise<ReconciliationResult<PauseResponse>> {
  if (!isReconciliationDaemonLive()) {
    STUB_STATE.paused = paused;
    return { data: { ok: true, paused: STUB_STATE.paused }, source: "stub" };
  }
  // Mutation: idempotent — the caller specifies the desired state, so a
  // retry after a lost response cannot double-flip the daemon.
  const data = await liveJson<PauseResponse>(
    `${API_BASE}/pause`,
    {
      method: "POST",
      body: JSON.stringify({ paused }),
    },
    (s: unknown) => {
      if (!s || typeof s !== "object" || typeof (s as { paused?: unknown }).paused !== "boolean") {
        throw new ReconciliationLiveError("pause response missing paused boolean");
      }
      const ok = (s as { ok?: unknown }).ok === true;
      return { ok, paused: (s as { paused: boolean }).paused };
    },
  );
  if (!data.ok) {
    throw new ReconciliationLiveError("daemon refused pause (ok=false)");
  }
  return { data, source: "live" };
}

// ─── Test-only utilities ────────────────────────────────────────────────────

/** Reset module-local stub state between test suites. */
export function __resetStubStateForTests(): void {
  STUB_STATE.settings = deepClone(DEFAULT_STUB_SETTINGS);
  STUB_STATE.paused = false;
  STUB_STATE.lastCycleAt = Date.now() - 4 * 60_000;
}
