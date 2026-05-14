import { test, expect, describe } from "bun:test";
import { validatePostInput } from "../post";
import {
  LI_POST_SELECTORS,
  LI_POST_TEXT_MAX,
  LI_URLS,
} from "../linkedin-selectors";

describe("validatePostInput", () => {
  test("rejects empty text", () => {
    expect(validatePostInput({ text: "" }).ok).toBe(false);
    expect(validatePostInput({ text: "   " }).ok).toBe(false);
  });
  test("accepts a normal post body", () => {
    expect(validatePostInput({ text: "Hello world." }).ok).toBe(true);
  });
  test(`rejects text longer than ${LI_POST_TEXT_MAX} chars`, () => {
    const r = validatePostInput({ text: "x".repeat(LI_POST_TEXT_MAX + 1) });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain(String(LI_POST_TEXT_MAX));
  });
});

describe("LI_POST_SELECTORS structure", () => {
  test("each selector group is a non-empty array of strings", () => {
    for (const [key, value] of Object.entries(LI_POST_SELECTORS)) {
      expect(Array.isArray(value)).toBe(true);
      expect((value as readonly unknown[]).length).toBeGreaterThan(0);
      for (const sel of value as readonly unknown[]) {
        expect(typeof sel).toBe("string");
        expect((sel as string).length).toBeGreaterThan(0);
      }
      void key;
    }
  });
});

describe("LI_URLS", () => {
  test("feed URL is the LinkedIn home feed", () => {
    expect(LI_URLS.feed).toContain("linkedin.com");
    expect(LI_URLS.feed).toContain("/feed/");
  });
});
