import { describe, test, expect } from "bun:test";
import { clampN, MAX_N } from "../h100-client";

describe("clampN — input validation (BUG-A5-8)", () => {
  test("uses fallback when n is undefined", () => {
    expect(clampN(undefined)).toBe(20);
  });
  test("uses passed fallback for non-numeric", () => {
    expect(clampN("not a number", 5)).toBe(5);
  });
  test("clamps NaN to fallback", () => {
    expect(clampN(NaN)).toBe(20);
  });
  test("clamps Infinity to fallback", () => {
    expect(clampN(Infinity)).toBe(20);
  });
  test("clamps very large n to MAX_N", () => {
    expect(clampN(10_000)).toBe(MAX_N);
  });
  test("clamps zero up to 1", () => {
    expect(clampN(0)).toBe(1);
  });
  test("clamps negative up to 1", () => {
    expect(clampN(-5)).toBe(1);
  });
  test("floors fractional n", () => {
    expect(clampN(7.9)).toBe(7);
  });
  test("preserves valid n in range", () => {
    expect(clampN(15)).toBe(15);
  });
  test("MAX_N is itself the upper bound", () => {
    expect(clampN(MAX_N)).toBe(MAX_N);
    expect(clampN(MAX_N + 1)).toBe(MAX_N);
  });
});
