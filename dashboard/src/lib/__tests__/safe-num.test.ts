import { test, expect, describe } from "bun:test";
import { parseFiniteInt, parseFiniteFloat } from "../safe-num";

describe("parseFiniteInt", () => {
  test("returns fallback for null/undefined/empty", () => {
    expect(parseFiniteInt(null, 10)).toBe(10);
    expect(parseFiniteInt(undefined, 10)).toBe(10);
    expect(parseFiniteInt("", 10)).toBe(10);
    expect(parseFiniteInt("   ", 10)).toBe(10);
  });

  test("returns fallback for non-numeric strings (NaN guard)", () => {
    expect(parseFiniteInt("abc", 10)).toBe(10);
    expect(parseFiniteInt("12abc", 10)).toBe(10);
    expect(parseFiniteInt({}, 10)).toBe(10);
  });

  test("returns fallback for Infinity / NaN numbers", () => {
    expect(parseFiniteInt(Infinity, 10)).toBe(10);
    expect(parseFiniteInt(-Infinity, 10)).toBe(10);
    expect(parseFiniteInt(NaN, 10)).toBe(10);
  });

  test("parses valid numeric strings + numbers", () => {
    expect(parseFiniteInt("42", 0)).toBe(42);
    expect(parseFiniteInt(42, 0)).toBe(42);
    expect(parseFiniteInt("-5", 0)).toBe(-5);
  });

  test("BUG-A2-21: rejects non-integer floats (returns fallback, does NOT silently truncate)", () => {
    // Previously truncated `3.7` → 3 silently, masking obviously-invalid input.
    expect(parseFiniteInt("3.7", 0)).toBe(0);
    expect(parseFiniteInt(-3.7, 99)).toBe(99);
  });

  test("clamps to min/max", () => {
    expect(parseFiniteInt("100", 0, { max: 50 })).toBe(50);
    expect(parseFiniteInt("-100", 0, { min: 0 })).toBe(0);
    expect(parseFiniteInt("25", 0, { min: 0, max: 50 })).toBe(25);
  });

  test("clamping does not mask invalid input", () => {
    expect(parseFiniteInt("abc", 99, { min: 0, max: 50 })).toBe(99);
  });

  test("rejects hex / scientific / leading whitespace-control-chars", () => {
    // Number("0x10") === 16 (hex) — we want decimal-integer only.
    expect(parseFiniteInt("0x10", 7)).toBe(7);
    // Number("1e3") === 1000 (scientific) — reject.
    expect(parseFiniteInt("1e3", 7)).toBe(7);
    // Embedded whitespace inside the number ("5 0") — reject.
    expect(parseFiniteInt("5 0", 7)).toBe(7);
    // Plain decimal still works.
    expect(parseFiniteInt("42", 0)).toBe(42);
  });
});

describe("parseFiniteFloat", () => {
  test("preserves decimals", () => {
    expect(parseFiniteFloat("3.14", 0)).toBeCloseTo(3.14);
  });
  test("rejects NaN/Infinity", () => {
    expect(parseFiniteFloat(NaN, 1)).toBe(1);
    expect(parseFiniteFloat(Infinity, 1)).toBe(1);
  });
});
