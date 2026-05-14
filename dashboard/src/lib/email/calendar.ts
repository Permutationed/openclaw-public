/**
 * Google Calendar free-slot finder for the email "Schedule a meeting"
 * draft helper.
 *
 * Reads OAuth credentials persisted by `scripts/google-oauth.ts` from
 * `~/.openclaw/dashboard/email/google-calendar.json`. Throws
 * `CalendarNotConnectedError` if the file is missing — the API route
 * surfaces that as a 503 with `action: "run-oauth"` so the UI can prompt
 * the user.
 *
 * Network calls go through an injectable `fetch` so unit tests can stub
 * responses without spinning up a server. Same DI pattern as
 * `BedrockInvoke` in `ai-draft.ts`.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface Slot {
  startISO: string;
  endISO: string;
}

export interface FindFreeSlotsOpts {
  /** Slot length in minutes. Must be > 0. */
  durationMin: number;
  /** Search window. `endISO` must come after `startISO`. */
  window: { startISO: string; endISO: string };
  /** IANA timezone (e.g. "America/Los_Angeles"). Forwarded to freeBusy. */
  tz: string;
  /**
   * Boundary (in minutes) to round slot start times to (default 30 → :00 / :30).
   * 60 → top of the hour only.
   */
  boundaryMin?: number;
}

export interface CalendarCredentials {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
}

/** Minimal `fetch` shape we depend on — easy to stub in tests. */
export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * BUG_AUDIT #111 (P2): Google Calendar fetches previously had no timeout, so
 * a stuck connection (DNS hang, mid-TLS silence, server holding the request)
 * would leave the email page's slot finder waiting forever. Wrap each fetch
 * in an AbortController with a 15s default budget. Tests can override via
 * `CALENDAR_FETCH_TIMEOUT_MS`.
 */
export const CALENDAR_FETCH_TIMEOUT_MS = Number.isFinite(
  Number(process.env.CALENDAR_FETCH_TIMEOUT_MS),
)
  ? Math.max(1000, Number(process.env.CALENDAR_FETCH_TIMEOUT_MS))
  : 15_000;

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number = CALENDAR_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  // Honor caller-provided signals: if the caller already passed one, we
  // chain by aborting our controller when their signal fires.
  const callerSignal = init.signal as AbortSignal | undefined;
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener(
      "abort",
      () => controller.abort(callerSignal.reason),
      { once: true },
    );
  }
  const timer = setTimeout(() => {
    try {
      controller.abort(new Error(`calendar fetch timed out after ${timeoutMs}ms`));
    } catch {
      controller.abort();
    }
  }, timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export interface FindFreeSlotsDeps {
  /** Override the JSON-on-disk loader (tests inject a stub). */
  loadCredentials?: () => Promise<CalendarCredentials | null>;
  /** Override `globalThis.fetch` (tests inject a stub). */
  fetch?: FetchLike;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class CalendarNotConnectedError extends Error {
  constructor(
    message = "Google Calendar is not connected. Run `bun scripts/google-oauth.ts` first.",
  ) {
    super(message);
    this.name = "CalendarNotConnectedError";
  }
}

// ---------------------------------------------------------------------------
// Storage (HOME-relative JSON file)
// ---------------------------------------------------------------------------

export const CALENDAR_CREDS_PATH = join(
  env.HOME,
  ".openclaw",
  "dashboard",
  "email",
  "google-calendar.json",
);

/** Default loader — reads the JSON file, returns null if absent. */
export async function loadCalendarCredentialsFromDisk(): Promise<CalendarCredentials | null> {
  let raw: string;
  try {
    raw = await fs.readFile(CALENDAR_CREDS_PATH, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`calendar credentials file is not valid JSON: ${CALENDAR_CREDS_PATH}`);
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  const refreshToken = typeof obj.refreshToken === "string" ? obj.refreshToken : "";
  const clientId = typeof obj.clientId === "string" ? obj.clientId : "";
  const clientSecret = typeof obj.clientSecret === "string" ? obj.clientSecret : "";
  if (!refreshToken || !clientId || !clientSecret) return null;
  return { refreshToken, clientId, clientSecret };
}

/** Persist credentials with mode 0600 (only the owner can read). */
export async function persistCalendarCredentials(
  creds: CalendarCredentials,
): Promise<void> {
  const dir = join(env.HOME, ".openclaw", "dashboard", "email");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(CALENDAR_CREDS_PATH, JSON.stringify(creds, null, 2), {
    mode: 0o600,
  });
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit testing)
// ---------------------------------------------------------------------------

interface ParsedInterval {
  start: number;
  end: number;
}

/** Subtract a list of busy intervals from `window`, returning the free gaps. */
export function subtractBusyIntervals(
  window: { startISO: string; endISO: string },
  busy: Array<{ start: string; end: string }>,
): Slot[] {
  const winStart = Date.parse(window.startISO);
  const winEnd = Date.parse(window.endISO);
  if (!Number.isFinite(winStart) || !Number.isFinite(winEnd) || winEnd <= winStart) {
    return [];
  }

  // Clip to window, drop empty intervals, merge overlaps.
  const clipped: ParsedInterval[] = [];
  for (const b of busy) {
    const s = Math.max(Date.parse(b.start), winStart);
    const e = Math.min(Date.parse(b.end), winEnd);
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) clipped.push({ start: s, end: e });
  }
  clipped.sort((a, b) => a.start - b.start);
  const merged: ParsedInterval[] = [];
  for (const iv of clipped) {
    const last = merged[merged.length - 1];
    if (last && iv.start <= last.end) {
      last.end = Math.max(last.end, iv.end);
    } else {
      merged.push({ ...iv });
    }
  }

  // Walk gaps between merged intervals.
  const gaps: Slot[] = [];
  let cursor = winStart;
  for (const iv of merged) {
    if (iv.start > cursor) {
      gaps.push({
        startISO: new Date(cursor).toISOString(),
        endISO: new Date(iv.start).toISOString(),
      });
    }
    cursor = Math.max(cursor, iv.end);
  }
  if (cursor < winEnd) {
    gaps.push({
      startISO: new Date(cursor).toISOString(),
      endISO: new Date(winEnd).toISOString(),
    });
  }
  return gaps;
}

/** Round `t` up to the next multiple of `boundaryMin` minutes (UTC-aligned). */
export function roundUpToBoundary(t: Date, boundaryMin: number): Date {
  const ms = boundaryMin * 60_000;
  const v = t.getTime();
  const rounded = Math.ceil(v / ms) * ms;
  return new Date(rounded);
}

/** Cut each gap into back-to-back `durationMin` slots aligned to `boundaryMin`. */
export function chunkGapsIntoSlots(
  gaps: Slot[],
  opts: { durationMin: number; boundaryMin: number },
): Slot[] {
  const { durationMin, boundaryMin } = opts;
  const durationMs = durationMin * 60_000;
  const out: Slot[] = [];
  for (const gap of gaps) {
    const gapStart = Date.parse(gap.startISO);
    const gapEnd = Date.parse(gap.endISO);
    if (!Number.isFinite(gapStart) || !Number.isFinite(gapEnd)) continue;
    let cursor = roundUpToBoundary(new Date(gapStart), boundaryMin).getTime();
    while (cursor + durationMs <= gapEnd) {
      out.push({
        startISO: new Date(cursor).toISOString(),
        endISO: new Date(cursor + durationMs).toISOString(),
      });
      cursor += durationMs;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Google OAuth + freeBusy plumbing
// ---------------------------------------------------------------------------

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_FREEBUSY_URL = "https://www.googleapis.com/calendar/v3/freeBusy";
const GOOGLE_CALENDAR_LIST_URL =
  "https://www.googleapis.com/calendar/v3/users/me/calendarList";
/** Hard cap on calendars we'll query in one freeBusy call so a noisy
 *  account (subscribed sports schedules, etc.) can't blow up the
 *  request. Google's own freeBusy items array is capped at 50. */
const MAX_CALENDARS_PER_FREEBUSY = 50;

/** Exchange the refresh token for a short-lived access token. */
export async function exchangeRefreshToken(
  creds: CalendarCredentials,
  fetchImpl: FetchLike,
): Promise<string> {
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    refresh_token: creds.refreshToken,
    grant_type: "refresh_token",
  });
  // BUG_AUDIT #111: bound the OAuth token exchange.
  const res = await fetchWithTimeout(fetchImpl, GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!res.ok) {
    // Don't echo the body — it may include the refresh token.
    throw new Error(`token exchange failed: HTTP ${res.status}`);
  }
  let payload: { access_token?: string };
  try {
    payload = (await res.json()) as { access_token?: string };
  } catch {
    throw new Error("token exchange failed: invalid JSON response");
  }
  if (!payload.access_token || typeof payload.access_token !== "string") {
    throw new Error("token exchange failed: no access_token in response");
  }
  return payload.access_token;
}

interface FreeBusyResponse {
  calendars?: Record<string, { busy?: Array<{ start: string; end: string }> }>;
}

interface CalendarListEntry {
  id?: string;
  selected?: boolean;
  primary?: boolean;
  /** "freeBusyReader" | "reader" | "writer" | "owner" — anything other
   *  than "freeBusyReader" can read events for busy calculation. */
  accessRole?: string;
  hidden?: boolean;
  deleted?: boolean;
}

interface CalendarListResponse {
  items?: CalendarListEntry[];
}

/**
 * B-11: ask Google for the calendars the user wants the dashboard to
 * see, so freeBusy considers secondary/work/school calendars instead
 * of just `primary`. Returns calendar IDs filtered to the ones the user
 * has selected (or, if none has the `selected` flag set true, every
 * non-hidden non-deleted calendar). Falls back to ["primary"] on any
 * non-OK response so a transient calendarList outage degrades to the
 * old behavior rather than blocking scheduling.
 */
export async function listCalendarIds(
  accessToken: string,
  fetchImpl: FetchLike,
): Promise<string[]> {
  let res: Response;
  try {
    // BUG_AUDIT #111: bound calendarList; failure → fallback to primary.
    res = await fetchWithTimeout(
      fetchImpl,
      `${GOOGLE_CALENDAR_LIST_URL}?minAccessRole=reader`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${accessToken}` },
      },
    );
  } catch {
    return ["primary"];
  }
  if (!res.ok) return ["primary"];
  let payload: CalendarListResponse;
  try {
    payload = (await res.json()) as CalendarListResponse;
  } catch {
    return ["primary"];
  }
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (items.length === 0) return ["primary"];

  // Prefer explicitly-selected calendars (Google Calendar's UI checkbox).
  const explicitlySelected = items.filter(
    (c) => c.selected === true && !c.hidden && !c.deleted && typeof c.id === "string",
  );
  const candidates =
    explicitlySelected.length > 0
      ? explicitlySelected
      : items.filter(
          (c) => !c.hidden && !c.deleted && typeof c.id === "string",
        );
  const ids = candidates
    .map((c) => c.id as string)
    .slice(0, MAX_CALENDARS_PER_FREEBUSY);
  // Always make sure `primary` is queried even if the calendarList
  // doesn't return an entry under that alias (rare, but cheap insurance).
  if (!ids.some((id) => id === "primary" || items.find((c) => c.id === id)?.primary)) {
    ids.unshift("primary");
  }
  // De-dupe while preserving order.
  return Array.from(new Set(ids)).slice(0, MAX_CALENDARS_PER_FREEBUSY);
}

/**
 * POST a freeBusy.query across one or more calendar ids and merge all
 * busy intervals. B-11: previously hardcoded `items: [{id: "primary"}]`
 * which silently ignored events on secondary calendars (work, subscribed,
 * school) — the scheduler then suggested times that conflicted with
 * those events.
 */
async function queryFreeBusy(
  accessToken: string,
  opts: { startISO: string; endISO: string; tz: string; calendarIds?: string[] },
  fetchImpl: FetchLike,
): Promise<Array<{ start: string; end: string }>> {
  const ids =
    Array.isArray(opts.calendarIds) && opts.calendarIds.length > 0
      ? opts.calendarIds.slice(0, MAX_CALENDARS_PER_FREEBUSY)
      : ["primary"];
  // BUG_AUDIT #111: bound the freeBusy request.
  const res = await fetchWithTimeout(fetchImpl, GOOGLE_FREEBUSY_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      timeMin: opts.startISO,
      timeMax: opts.endISO,
      timeZone: opts.tz,
      items: ids.map((id) => ({ id })),
    }),
  });
  if (!res.ok) {
    throw new Error(`freeBusy query failed: HTTP ${res.status}`);
  }
  let payload: FreeBusyResponse;
  try {
    payload = (await res.json()) as FreeBusyResponse;
  } catch {
    throw new Error("freeBusy query failed: invalid JSON response");
  }
  const cals = payload.calendars ?? {};
  const merged: Array<{ start: string; end: string }> = [];
  for (const key of Object.keys(cals)) {
    const busy = cals[key]?.busy;
    if (Array.isArray(busy)) {
      for (const b of busy) {
        if (b && typeof b.start === "string" && typeof b.end === "string") {
          merged.push({ start: b.start, end: b.end });
        }
      }
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function findFreeSlots(
  opts: FindFreeSlotsOpts,
  deps: FindFreeSlotsDeps = {},
): Promise<Slot[]> {
  if (!Number.isFinite(opts.durationMin) || opts.durationMin <= 0) {
    throw new Error("durationMin must be a positive number");
  }
  const winStart = Date.parse(opts.window.startISO);
  const winEnd = Date.parse(opts.window.endISO);
  if (!Number.isFinite(winStart) || !Number.isFinite(winEnd)) {
    throw new Error("window startISO/endISO must be ISO timestamps");
  }
  if (winEnd <= winStart) {
    throw new Error("window endISO must be after startISO");
  }

  const loadCreds = deps.loadCredentials ?? loadCalendarCredentialsFromDisk;
  const fetchImpl = deps.fetch ?? (globalThis.fetch as FetchLike);

  const creds = await loadCreds();
  if (!creds) {
    throw new CalendarNotConnectedError();
  }

  const accessToken = await exchangeRefreshToken(creds, fetchImpl);
  // B-11: discover all selected calendars instead of hardcoding
  // `primary`. listCalendarIds falls back to ["primary"] on any error,
  // so a calendarList outage degrades to the old behavior rather than
  // failing the slot query entirely.
  const calendarIds = await listCalendarIds(accessToken, fetchImpl);
  const busy = await queryFreeBusy(
    accessToken,
    {
      startISO: opts.window.startISO,
      endISO: opts.window.endISO,
      tz: opts.tz,
      calendarIds,
    },
    fetchImpl,
  );
  const gaps = subtractBusyIntervals(opts.window, busy);
  const boundaryMin = opts.boundaryMin ?? 30;
  return chunkGapsIntoSlots(gaps, {
    durationMin: opts.durationMin,
    boundaryMin,
  });
}
