import { test, expect, describe } from "bun:test";
import { dmBodyFingerprint, validateDmInput } from "../dm";
import {
  LI_DM_SELECTORS,
  LI_DM_TEXT_MAX,
  isLinkedInProfileUrl,
} from "../linkedin-selectors";

describe("validateDmInput", () => {
  test("rejects non-LinkedIn URLs", () => {
    expect(
      validateDmInput({ profileUrl: "https://twitter.com/josh", text: "hi" }).ok,
    ).toBe(false);
  });
  test("accepts a typical /in/<vanity> URL", () => {
    const r = validateDmInput({
      profileUrl: "https://www.linkedin.com/in/josh-wang/",
      text: "hi",
    });
    expect(r.ok).toBe(true);
  });
  test("rejects empty text", () => {
    expect(
      validateDmInput({
        profileUrl: "https://www.linkedin.com/in/josh-wang/",
        text: "   ",
      }).ok,
    ).toBe(false);
  });
  test(`rejects text longer than ${LI_DM_TEXT_MAX} chars`, () => {
    const r = validateDmInput({
      profileUrl: "https://www.linkedin.com/in/josh-wang/",
      text: "x".repeat(LI_DM_TEXT_MAX + 1),
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain(String(LI_DM_TEXT_MAX));
  });
});

describe("isLinkedInProfileUrl", () => {
  test("recognizes www, no-www, regional subdomains", () => {
    expect(isLinkedInProfileUrl("https://www.linkedin.com/in/josh-wang")).toBe(true);
    expect(isLinkedInProfileUrl("https://linkedin.com/in/josh-wang/")).toBe(true);
    expect(isLinkedInProfileUrl("https://uk.linkedin.com/in/jane-doe/")).toBe(true);
  });
  test("rejects /pub/ and /company/ URLs", () => {
    expect(isLinkedInProfileUrl("https://www.linkedin.com/company/astraea")).toBe(false);
    expect(isLinkedInProfileUrl("https://www.linkedin.com/pub/joshua")).toBe(false);
  });
  test("rejects garbage", () => {
    expect(isLinkedInProfileUrl("not a url")).toBe(false);
    expect(isLinkedInProfileUrl("")).toBe(false);
  });
});

describe("LI_DM_SELECTORS structure", () => {
  test("each selector group is a non-empty array of strings", () => {
    for (const [key, value] of Object.entries(LI_DM_SELECTORS)) {
      expect(Array.isArray(value)).toBe(true);
      expect((value as readonly unknown[]).length).toBeGreaterThan(0);
      for (const sel of value as readonly unknown[]) {
        expect(typeof sel).toBe("string");
        expect((sel as string).length).toBeGreaterThan(0);
        // catch the obvious copy-paste bug of leaving x.com selectors here
        expect(sel as string).not.toContain("tweet");
      }
      // suppress unused-var lint
      void key;
    }
  });

  // BUG-A-17 (high): every Message-button candidate must be scoped to
  // `main` so a missing top-card CTA cannot fall through and click the
  // global LinkedIn header messaging button.
  test("messageButton selectors are all scoped to main", () => {
    for (const sel of LI_DM_SELECTORS.messageButton) {
      expect(sel.startsWith("main ")).toBe(true);
    }
  });
});

describe("dmBodyFingerprint (BUG-A-18)", () => {
  test("returns a non-empty fingerprint for a normal body", () => {
    expect(dmBodyFingerprint("Hello there, friend!")).toBe("Hello there, friend!");
  });
  test("normalises whitespace so cross-line bodies still match", () => {
    expect(dmBodyFingerprint("hi\n\n  Josh   —\nhope all\twell")).toBe(
      "hi Josh — hope all well",
    );
  });
  test("trims to 80 characters so render rounding does not break contains", () => {
    const long = "x".repeat(500);
    expect(dmBodyFingerprint(long)).toHaveLength(80);
  });
  test("returns empty string for blank input", () => {
    expect(dmBodyFingerprint("   \n\t  ")).toBe("");
  });
});
