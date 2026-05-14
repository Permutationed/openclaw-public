// dashboard/src/lib/leads/__tests__/mute.test.ts
import { describe, it, expect } from "vitest";
import { extractDomain, DEFAULT_MUTE_PATTERNS } from "../mute";

describe("extractDomain", () => {
  it("returns the domain part of an email", () => {
    expect(extractDomain("a@b.com")).toBe("b.com");
  });
  it("lowercases", () => {
    expect(extractDomain("A@B.COM")).toBe("b.com");
  });
  it("returns empty string for malformed input", () => {
    expect(extractDomain("noatsign")).toBe("");
  });
  it("strips display name", () => {
    expect(extractDomain("Joe <joe@example.com>")).toBe("example.com");
  });
});

describe("DEFAULT_MUTE_PATTERNS", () => {
  it("includes mass-mailer hosts seen in the operator's inbox", () => {
    const all = DEFAULT_MUTE_PATTERNS.map((p) => p.pattern);
    expect(all).toContain("em.efollett.com");
    expect(all).toContain("svc4all.stanford.edu");
    expect(all).toContain("sharesupporters.stanford.edu");
  });
  it("each entry has type domain or regex (not sender)", () => {
    for (const p of DEFAULT_MUTE_PATTERNS) {
      expect(["domain", "regex"]).toContain(p.patternType);
    }
  });
});
