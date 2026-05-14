import { describe, expect, test } from "bun:test";
import { parseCron, isValidCronExpr } from "../cron-expr";

describe("cron weekday 7 alias (BUG_AUDIT #024)", () => {
  test("accepts '0 0 * * 7' as Sunday", () => {
    expect(isValidCronExpr("0 0 * * 7")).toBe(true);
    const parsed = parseCron("0 0 * * 7");
    // 7 should be canonicalized to 0 (Sunday)
    expect(parsed.dow.has(0)).toBe(true);
    expect(parsed.dow.has(7)).toBe(false);
  });
  test("still accepts '0 0 * * 0'", () => {
    expect(isValidCronExpr("0 0 * * 0")).toBe(true);
  });
  test("rejects '0 0 * * 8'", () => {
    expect(isValidCronExpr("0 0 * * 8")).toBe(false);
  });
});
