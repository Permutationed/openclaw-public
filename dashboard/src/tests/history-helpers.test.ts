import { test, expect } from "bun:test";
import {
  parseCronTime,
  tsMs,
  fmtClock,
  fmtDate,
} from "../components/history/views/_helpers";
import {
  dedupeSessions,
  normalizeMeta,
} from "../components/history/views/TranscriptsView";
import { buildRows } from "../components/history/views/ScheduleView";
import type { SessionMeta } from "../lib/types";

// ---------------- parseCronTime (A3.1) ----------------

test("parseCronTime: pure-digit minute/hour returns HH:MM", () => {
  expect(parseCronTime("30 7 * * *")).toBe("07:30");
  expect(parseCronTime("0 0 * * *")).toBe("00:00");
  expect(parseCronTime("5 14 * * *")).toBe("14:05");
});

test("parseCronTime: step minute returns 'every Nmin'", () => {
  expect(parseCronTime("*/5 * * * *")).toBe("every 5min");
  expect(parseCronTime("*/15 * * * *")).toBe("every 15min");
});

test("parseCronTime: step hour returns 'every Nh'", () => {
  expect(parseCronTime("0 */4 * * *")).toBe("every 4h");
});

test("parseCronTime: returns the cron string for other recurring patterns instead of null", () => {
  // The original bug: a non-pure-digit minute/hour fell to null and
  // mapped to "unscheduled" — a lie. We now show the cron expression.
  expect(parseCronTime("0 9-17 * * 1-5")).toBe("0 9-17 * * 1-5");
  expect(parseCronTime("0,30 * * * *")).toBe("0,30 * * * *");
});

test("parseCronTime: returns null for empty / null / whitespace input", () => {
  expect(parseCronTime(null)).toBeNull();
  expect(parseCronTime("")).toBeNull();
  expect(parseCronTime("   ")).toBeNull();
});

test("parseCronTime: expands cron @ macros to a meaningful label", () => {
  expect(parseCronTime("@hourly")).toBe("every 1h");
  expect(parseCronTime("@daily")).toBe("00:00");
  expect(parseCronTime("@midnight")).toBe("00:00");
  expect(parseCronTime("@weekly")).toBe("00:00 (Sun)");
  expect(parseCronTime("@monthly")).toBe("00:00 (1st)");
  expect(parseCronTime("@yearly")).toBe("00:00 (Jan 1)");
  expect(parseCronTime("@annually")).toBe("00:00 (Jan 1)");
});

test("parseCronTime: macros are case-insensitive", () => {
  expect(parseCronTime("@HOURLY")).toBe("every 1h");
  expect(parseCronTime("  @Daily  ")).toBe("00:00");
});

// ---------------- tsMs (A3.4) ----------------

test("tsMs: handles ISO with timezone offsets chronologically", () => {
  // The pre-fix bug: localeCompare on ISO strings with mixed timezone
  // offsets gives the WRONG chronological ordering. The "+05:00" string
  // with the "2024" prefix below is actually 4 hours EARLIER in UTC than
  // the bare-Z "2023" string.
  const earlierUtc = "2024-01-01T00:00:00+05:00"; // UTC: 2023-12-31 19:00
  const laterUtc = "2023-12-31T23:00:00Z";        // UTC: 2023-12-31 23:00
  expect(tsMs(earlierUtc)).toBeLessThan(tsMs(laterUtc));
  // localeCompare picks them in the OPPOSITE order — pin that here so a
  // regression to the buggy comparison is caught.
  expect(earlierUtc.localeCompare(laterUtc)).toBeGreaterThan(0);
});

test("tsMs: returns 0 for missing/invalid input", () => {
  expect(tsMs(undefined)).toBe(0);
  expect(tsMs(null)).toBe(0);
  expect(tsMs("")).toBe(0);
  expect(tsMs("garbage")).toBe(0);
});

// ---------------- fmtClock / fmtDate (A3.5, A3.6) ----------------

test("fmtClock: returns dash for missing or invalid input — never 'Invalid Date'", () => {
  expect(fmtClock("")).toBe("—");
  expect(fmtClock(undefined)).toBe("—");
  expect(fmtClock(null)).toBe("—");
  expect(fmtClock("malformed")).toBe("—");
});

test("fmtClock: formats valid ISO as HH:MM (local TZ)", () => {
  const out = fmtClock("2024-06-01T13:45:00Z");
  expect(out).toMatch(/^\d{2}:\d{2}$/);
});

test("fmtDate: returns dash for missing or invalid input", () => {
  expect(fmtDate("")).toBe("—");
  expect(fmtDate(null)).toBe("—");
  expect(fmtDate("not iso")).toBe("—");
});

test("fmtDate: formats valid ISO as 'YYYY-MM-DD HH:MM:SS'", () => {
  expect(fmtDate("2024-06-01T13:45:30Z")).toBe("2024-06-01 13:45:30");
});

// ---------------- normalizeMeta (A3.5) ----------------

test("normalizeMeta: missing timestamps become empty strings, not 1970", () => {
  const meta = normalizeMeta({ id: "abc" });
  expect(meta).not.toBeNull();
  expect(meta?.createdAt).toBe("");
  expect(meta?.updatedAt).toBe("");
});

test("normalizeMeta: snake_case timestamps are accepted", () => {
  const meta = normalizeMeta({
    id: "abc",
    created_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-01-02T00:00:00Z",
  });
  expect(meta?.createdAt).toBe("2024-01-01T00:00:00Z");
  expect(meta?.updatedAt).toBe("2024-01-02T00:00:00Z");
});

test("normalizeMeta: rejects non-string id", () => {
  expect(normalizeMeta({})).toBeNull();
  expect(normalizeMeta({ id: 123 })).toBeNull();
  expect(normalizeMeta(null)).toBeNull();
});

// ---------------- dedupeSessions (A3.4) ----------------

test("dedupeSessions: keeps the chronologically newest entry across TZ formats", () => {
  // The "+05:00 / 2024" entry is actually 4 hours EARLIER in UTC than the
  // bare-Z / 2023 entry — but localeCompare orders the "2024" string as
  // "newer" because it sorts by string. Dedupe must pick the bare-Z row.
  const olderUtc: SessionMeta = {
    id: "x",
    createdAt: "2024-01-01T00:00:00+05:00",
    updatedAt: "2024-01-01T00:00:00+05:00", // UTC 2023-12-31 19:00
    events: 1,
  };
  const newerUtc: SessionMeta = {
    id: "x",
    createdAt: "2023-12-31T23:00:00Z",
    updatedAt: "2023-12-31T23:00:00Z", // UTC 2023-12-31 23:00 (later)
    events: 2,
  };
  // Reorder: list olderUtc first so a localeCompare-based dedupe (the
  // pre-fix code) would keep the wrong row.
  const result = dedupeSessions([olderUtc, newerUtc]);
  expect(result).toHaveLength(1);
  expect(result[0].id).toBe("x");
  expect(result[0].updatedAt).toBe("2023-12-31T23:00:00Z");
});

test("dedupeSessions: ties on updatedAt fall back to createdAt for deterministic ordering", () => {
  const sameUpdated = "2024-06-01T12:00:00Z";
  const a: SessionMeta = {
    id: "x",
    createdAt: "2024-06-01T11:00:00Z",
    updatedAt: sameUpdated,
    events: 1,
  };
  const b: SessionMeta = {
    id: "x",
    createdAt: "2024-06-01T10:00:00Z", // older creation
    updatedAt: sameUpdated,
    events: 2,
  };
  // a was created later so it should win the tiebreak.
  const result = dedupeSessions([b, a]);
  expect(result).toHaveLength(1);
  expect(result[0].createdAt).toBe("2024-06-01T11:00:00Z");
});

test("dedupeSessions: ties on both timestamps fall through deterministically (first wins)", () => {
  const a: SessionMeta = { id: "x", createdAt: "", updatedAt: "", events: 1 };
  const b: SessionMeta = { id: "x", createdAt: "", updatedAt: "", events: 2 };
  // Both ts=0, neither is "strictly newer"; the first encountered wins.
  const result = dedupeSessions([a, b]);
  expect(result).toHaveLength(1);
  expect(result[0].events).toBe(1);
});

test("dedupeSessions: distinct ids all kept, sorted newest first", () => {
  const a: SessionMeta = { id: "a", createdAt: "", updatedAt: "2024-01-01T00:00:00Z", events: 0 };
  const b: SessionMeta = { id: "b", createdAt: "", updatedAt: "2024-02-01T00:00:00Z", events: 0 };
  const c: SessionMeta = { id: "c", createdAt: "", updatedAt: "2024-03-01T00:00:00Z", events: 0 };
  const result = dedupeSessions([a, b, c]);
  expect(result.map((r) => r.id)).toEqual(["c", "b", "a"]);
});

// ---------------- buildRows / parseCronTime integration (A3.1) ----------------

test("buildRows: step cron expression no longer maps to 'unscheduled'", () => {
  const rows = buildRows([
    {
      name: "every-5",
      entry: { enabled: true, cron: "*/5 * * * *", args: {} },
    } as Parameters<typeof buildRows>[0][0],
  ]);
  expect(rows).toHaveLength(1);
  expect(rows[0].time).toBe("every 5min");
});

test("buildRows: still groups disabled jobs out", () => {
  const rows = buildRows([
    {
      name: "off",
      entry: { enabled: false, cron: "30 7 * * *", args: {} },
    } as Parameters<typeof buildRows>[0][0],
  ]);
  expect(rows).toHaveLength(0);
});
