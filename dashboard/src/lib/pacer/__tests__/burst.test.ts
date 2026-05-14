import { test, expect, describe } from "bun:test";
import { msUntilQuietHoursEnd, computeBurstDelayMs } from "../burst";

describe("msUntilQuietHoursEnd", () => {
  test("returns 0 outside quiet hours", () => {
    // 12:00 local — outside 22-7 quiet window
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    expect(msUntilQuietHoursEnd("22-7", noon)).toBe(0);
  });

  test("returns positive ms inside quiet hours window", () => {
    const earlyMorning = new Date();
    earlyMorning.setHours(2, 30, 0, 0); // 2:30am, inside 22-7
    const wait = msUntilQuietHoursEnd("22-7", earlyMorning);
    expect(wait).toBeGreaterThan(0);
    // Should be roughly 4.5 hours (until 7am).
    expect(wait).toBeLessThanOrEqual(5 * 3600_000);
  });

  test("daytime quiet window 9-17 returns ms until 17:00", () => {
    const eleven = new Date();
    eleven.setHours(11, 0, 0, 0);
    const wait = msUntilQuietHoursEnd("9-17", eleven);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(7 * 3600_000);
  });

  test("malformed spec returns 0", () => {
    expect(msUntilQuietHoursEnd("garbage")).toBe(0);
    expect(msUntilQuietHoursEnd("99-99")).toBe(0);
  });

  test("step-walk is DST-correct (no infinite loop on spring-forward)", () => {
    // We can't trivially simulate a real local DST in pure JS without
    // process.env.TZ, but the API contract is: never loop unboundedly.
    // Cap is 24h. Verify the function returns within a reasonable window
    // even when called at every hour of the day.
    const now = new Date(Date.UTC(2026, 2, 8, 7, 0, 0));
    for (let h = 0; h < 24; h += 1) {
      const probe = new Date(now);
      probe.setHours(h);
      const wait = msUntilQuietHoursEnd("22-7", probe);
      expect(wait).toBeGreaterThanOrEqual(0);
      expect(wait).toBeLessThanOrEqual(24 * 3600_000);
    }
  });
});

describe("computeBurstDelayMs", () => {
  test("non-positive total or window returns 60s", () => {
    expect(computeBurstDelayMs(0, 10)).toBe(60_000);
    expect(computeBurstDelayMs(10, 0)).toBe(60_000);
  });

  test("high-rate windows are not held to the old 15s artificial floor", () => {
    let sawFastDelay = false;
    for (let i = 0; i < 20; i += 1) {
      const d = computeBurstDelayMs(100, 1); // mean = 0.6s
      expect(d).toBeGreaterThanOrEqual(0);
      if (d < 15_000) sawFastDelay = true;
    }
    expect(sawFastDelay).toBe(true);
  });
});
