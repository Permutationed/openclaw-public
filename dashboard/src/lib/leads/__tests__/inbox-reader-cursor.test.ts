import { describe, expect, test } from "vitest";
import { isNewerCursor } from "../inbox-reader";

describe("isNewerCursor", () => {
  test("newer instant with different TZ wins over lex-larger earlier string", () => {
    // 12:30 PT (= 19:30 UTC) is later than 19:00 UTC
    const newerPt = "2026-05-11T12:30:00-07:00";
    const olderUtc = "2026-05-11T19:00:00Z";
    expect(isNewerCursor(newerPt, olderUtc)).toBe(true);
    expect(isNewerCursor(olderUtc, newerPt)).toBe(false);
  });
  test("returns false on equal instants", () => {
    expect(isNewerCursor("2026-05-11T10:00:00Z", "2026-05-11T10:00:00Z")).toBe(false);
  });
  test("returns false on invalid input rather than throwing", () => {
    expect(isNewerCursor("not-a-date", "2026-05-11T10:00:00Z")).toBe(false);
    expect(isNewerCursor("2026-05-11T10:00:00Z", "not-a-date")).toBe(false);
  });
});
