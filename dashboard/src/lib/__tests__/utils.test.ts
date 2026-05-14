import { test, expect, describe } from "bun:test";
import { fmtRelative, slugify } from "../utils";

describe("fmtRelative (BUG #59)", () => {
  test("returns dash for null/undefined/empty", () => {
    expect(fmtRelative(null)).toBe("—");
    expect(fmtRelative(undefined)).toBe("—");
    expect(fmtRelative("")).toBe("—");
  });

  test("returns dash for unparseable date", () => {
    expect(fmtRelative("not-a-date")).toBe("—");
  });

  test("returns 'just now' for future timestamps (clock skew)", () => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    expect(fmtRelative(future)).toBe("just now");
  });

  test("formats recent past in seconds/minutes/hours/days", () => {
    expect(fmtRelative(new Date(Date.now() - 5_000).toISOString())).toMatch(/^[0-9]+s ago$/);
    expect(fmtRelative(new Date(Date.now() - 5 * 60_000).toISOString())).toMatch(/m ago/);
    expect(fmtRelative(new Date(Date.now() - 5 * 60 * 60_000).toISOString())).toMatch(/h ago/);
    expect(fmtRelative(new Date(Date.now() - 5 * 24 * 60 * 60_000).toISOString())).toMatch(/d ago/);
  });

  test("accepts date-only ISO strings by anchoring to local midnight", () => {
    // E2-22: prior behaviour rejected `YYYY-MM-DD` strings as
    // timezone-ambiguous, but the dashboard surfaces date-only fields
    // (campaign createdAt, etc.) and rendering "—" was unhelpful. We now
    // anchor them to local midnight; a ±24h cross-browser drift is
    // acceptable for relative-time display.
    expect(fmtRelative("2024-01-15")).toMatch(/d ago$/);
    // Non-ISO strings still fall back so we don't parse arbitrary input.
    expect(fmtRelative("not a date")).toBe("—");
  });
});

describe("slugify", () => {
  test("lowercases and dasherizes", () => {
    expect(slugify("Q2 YC Founders!")).toBe("q2-yc-founders");
  });
  test("returns empty for empty/garbage", () => {
    expect(slugify("")).toBe("");
    expect(slugify("!@#$%")).toBe("");
  });
  test("caps at 60 chars", () => {
    const long = "a".repeat(100);
    expect(slugify(long).length).toBe(60);
  });
});
