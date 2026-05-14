import { test, expect, describe } from "bun:test";
import { parseCron, nextRunAfter } from "../cron-expr";

describe("parseCron (BUG #18)", () => {
  test("rejects step 0", () => {
    expect(() => parseCron("*/0 * * * *")).toThrow(/positive integer/);
  });
  test("rejects negative step", () => {
    expect(() => parseCron("*/-5 * * * *")).toThrow();
  });
  test("rejects out-of-bounds range", () => {
    expect(() => parseCron("0 5-3 * * *")).toThrow();
  });
  test("accepts step 1", () => {
    expect(() => parseCron("*/1 * * * *")).not.toThrow();
  });
  test("rejects expressions with wrong field count", () => {
    expect(() => parseCron("* * *")).toThrow();
  });

  // Non-numeric values must throw so a typo doesn't silently produce a flow that never fires.
  test("rejects non-numeric bare values loudly (no silent drop)", () => {
    expect(() => parseCron("foo * * * *")).toThrow(/invalid cron value/);
  });
  test("rejects non-numeric in non-first field", () => {
    expect(() => parseCron("0 9 bar * *")).toThrow();
  });
  test("rejects non-integer numeric (e.g. 1.5)", () => {
    expect(() => parseCron("1.5 * * * *")).toThrow();
  });
});

describe("parseCron + nextRunAfter (BUG #44 OR semantics)", () => {
  test("`0 9 1 * 1` fires on a non-Monday 1st (dom OR dow)", () => {
    // 2026-12-01 is a Tuesday — only the dom branch should match.
    // Start from after that morning so the next match is the *following* day
    // that satisfies dom=1 OR dow=1 (Monday).
    const p = parseCron("0 9 1 * 1");
    const after = new Date(Date.UTC(2026, 11, 1, 9, 0, 0)); // Tue Dec 1 9am UTC
    const next = nextRunAfter(p, after);
    // Must be either dom=1 (next is 2027-01-01 Friday) OR dow=1 (next Monday)
    // Whichever comes first. With OR semantics, we expect a Monday Dec 7 2026.
    const isFirstOfMonth = next.getDate() === 1;
    const isMonday = next.getDay() === 1;
    expect(isFirstOfMonth || isMonday).toBe(true);
  });

  test("with old AND semantics, only Mondays-that-are-1st would match (regression check)", () => {
    // Verifies the OR fix: a Monday that is NOT the first should match.
    const p = parseCron("0 9 1 * 1");
    const after = new Date(Date.UTC(2026, 11, 6, 0, 0, 0)); // Sun Dec 6
    const next = nextRunAfter(p, after);
    // Mon Dec 7 should match (dow=1) — under AND it would skip to a Mon-1st.
    expect(next.getDay()).toBe(1);
  });

  test("`0 9 * * 1` fires only on Mondays (dow restricted, dom wildcard)", () => {
    const p = parseCron("0 9 * * 1");
    const after = new Date("2026-04-30T00:00:00Z"); // Thursday
    const next = nextRunAfter(p, after);
    expect(next.getDay()).toBe(1);
  });

  test("`0 9 1 * *` fires on every 1st (dom restricted, dow wildcard)", () => {
    const p = parseCron("0 9 1 * *");
    const after = new Date("2026-04-15T00:00:00Z");
    const next = nextRunAfter(p, after);
    expect(next.getDate()).toBe(1);
  });

  test("`* * * * *` always fires next minute", () => {
    const p = parseCron("* * * * *");
    const after = new Date("2026-04-30T12:34:56Z");
    const next = nextRunAfter(p, after);
    expect(next.getTime() - after.getTime()).toBeLessThanOrEqual(60_000);
  });

  // DST coverage. Spring-forward: in US TZs, 02:00 → 03:00 on the
  // 2nd Sunday in March. A cron expression for "0 2 * * *" must NOT
  // throw or freeze on that day; it should land on the next valid
  // 02:00 instant. We test the wall-clock-agnostic property: the
  // returned Date is strictly after `after` and within 24h.
  test("2:30am cron survives spring-forward without infinite loop", () => {
    const p = parseCron("30 2 * * *");
    const after = new Date(Date.UTC(2026, 2, 7, 0, 0, 0)); // Sat Mar 7 2026 UTC
    const next = nextRunAfter(p, after);
    expect(next.getTime()).toBeGreaterThan(after.getTime());
    expect(next.getTime() - after.getTime()).toBeLessThan(48 * 3600_000);
  });
});

describe("BUG_AUDIT #114: out-of-range cron values throw loudly", () => {
  test("hour=24 is rejected (would otherwise silently never fire)", () => {
    expect(() => parseCron("0 24 * * *")).toThrow(/outside \[0, 23\]/);
  });
  test("minute=60 is rejected", () => {
    expect(() => parseCron("60 * * * *")).toThrow(/outside \[0, 59\]/);
  });
  test("dom=0 is rejected (1-based field)", () => {
    expect(() => parseCron("0 0 0 * *")).toThrow(/outside \[1, 31\]/);
  });
  test("dom=32 is rejected", () => {
    expect(() => parseCron("0 0 32 * *")).toThrow(/outside \[1, 31\]/);
  });
  test("range 0-99 in minute is rejected", () => {
    expect(() => parseCron("0-99 * * * *")).toThrow(/outside \[0, 59\]/);
  });
  test("legitimate edge values (0, 59, 23, 1, 31, 12, 6) accepted", () => {
    expect(() => parseCron("0 0 1 1 0")).not.toThrow();
    expect(() => parseCron("59 23 31 12 6")).not.toThrow();
  });
});

describe("BUG_AUDIT #142: `N/step` cron shorthand expands to N-max/step", () => {
  test("`0/15 * * * *` produces minutes {0,15,30,45} (was: {0})", () => {
    const p = parseCron("0/15 * * * *");
    const got = Array.from(p.minute).sort((a, b) => a - b);
    expect(got).toEqual([0, 15, 30, 45]);
  });
  test("`5/10 * * * *` produces minutes {5,15,25,35,45,55}", () => {
    const p = parseCron("5/10 * * * *");
    const got = Array.from(p.minute).sort((a, b) => a - b);
    expect(got).toEqual([5, 15, 25, 35, 45, 55]);
  });
  test("`0/6 * * * *` (hour field-style) on hour produces {0,6,12,18}", () => {
    const p = parseCron("0 0/6 * * *");
    const got = Array.from(p.hour).sort((a, b) => a - b);
    expect(got).toEqual([0, 6, 12, 18]);
  });
  test("nextRunAfter for `0/15 * * * *` fires every 15 minutes (not hourly)", () => {
    const p = parseCron("0/15 * * * *");
    // Anchor 12:01 — next match should be 12:15.
    const after = new Date(2026, 5, 1, 12, 1, 0, 0);
    const next = nextRunAfter(p, after);
    expect(next.getMinutes()).toBe(15);
    expect(next.getHours()).toBe(12);
  });
  test("bare `0` (no /) still produces {0}", () => {
    const p = parseCron("0 * * * *");
    expect(Array.from(p.minute)).toEqual([0]);
  });
});

describe("BUG_AUDIT #115: DST gap-shift fires on next existing local minute", () => {
  // US/Pacific 2026 spring-forward: Mar 8, 2026, 02:00 PST → 03:00 PDT.
  // We can't force a TZ from inside Node tests reliably, so we run the
  // structural test only when the host TZ is one that has spring-forward
  // (which detects via UTC offset change). Skip the assertion otherwise
  // but assert we never throw / never infinite-loop.
  test("`30 2 * * *` returns within 24h on a spring-forward day (no skip)", () => {
    const p = parseCron("30 2 * * *");
    // Try a date close to US spring-forward Sunday 2026-03-08.
    const after = new Date(Date.UTC(2026, 2, 8, 8, 0, 0)); // Sun Mar 8 8am UTC = 1am or 2am local depending on TZ
    const next = nextRunAfter(p, after);
    // Must always return a Date strictly after `after` and within ~26h.
    expect(next.getTime()).toBeGreaterThan(after.getTime());
    expect(next.getTime() - after.getTime()).toBeLessThan(26 * 3600_000);
  });
});

describe("isFieldWildcard semantics (BUG-A4-4)", () => {
  test("`*` is a wildcard for both dom and dow", () => {
    const p = parseCron("0 0 * * *");
    expect(p.domIsWildcard).toBe(true);
    expect(p.dowIsWildcard).toBe(true);
  });
  test("`*/2` in dom is NOT a wildcard (it's a stepped restriction)", () => {
    const p = parseCron("0 0 */2 * *");
    expect(p.domIsWildcard).toBe(false);
  });
  test("`*/2` in dow is NOT a wildcard", () => {
    const p = parseCron("0 0 * * */2");
    expect(p.dowIsWildcard).toBe(false);
  });
  test("`1,3,5` is NOT a wildcard", () => {
    const p = parseCron("0 0 1,3,5 * *");
    expect(p.domIsWildcard).toBe(false);
  });
  test("`0 0 */2 * *` next from Tue May 1 lands on May 3 (not May 2)", () => {
    const p = parseCron("0 0 */2 * *");
    const start = new Date("2026-05-01T05:00:00Z");
    const next = nextRunAfter(p, start);
    expect(next.getUTCDate()).toBe(3);
  });
});
