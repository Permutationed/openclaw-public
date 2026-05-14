import { describe, expect, test } from "bun:test";
import { codepointLength, validate } from "../rules";

describe("codepointLength (BUG #38 medium)", () => {
  test("ASCII string matches .length", () => {
    expect(codepointLength("hello world")).toBe(11);
  });

  test("emoji is counted once, not as 2 UTF-16 code units", () => {
    // 😀 (U+1F600) is one code point but two UTF-16 code units.
    const s = "😀";
    expect(s.length).toBe(2); // baseline JS behaviour
    expect(codepointLength(s)).toBe(1);
  });

  test("200 emoji string code-point length is 200, not 400", () => {
    const s = "😀".repeat(200);
    expect(s.length).toBe(400);
    expect(codepointLength(s)).toBe(200);
  });

  test("empty string is 0", () => {
    expect(codepointLength("")).toBe(0);
  });
});

describe("validate (BUG #38 medium)", () => {
  const baseRules = {
    max_length: 280,
    banned_phrases: [],
    required_disclaimers: [],
    max_posts_per_day: 3,
    max_replies_per_target_per_day: 1,
  };

  test("200-emoji tweet PASSES (code-point length 200, not 400)", () => {
    const tweet = "😀".repeat(200);
    const r = validate(tweet, baseRules);
    expect(r.valid).toBe(true);
    expect(r.issues).toEqual([]);
  });

  test("281-char ASCII tweet FAILS", () => {
    const r = validate("x".repeat(281), baseRules);
    expect(r.valid).toBe(false);
    expect(r.issues[0]).toContain("exceeds max_length (281 > 280)");
  });

  test("281-emoji tweet FAILS with code-point count, not byte count", () => {
    const r = validate("😀".repeat(281), baseRules);
    expect(r.valid).toBe(false);
    expect(r.issues[0]).toContain("(281 > 280)"); // not 562 > 280
  });
});
