import { describe, test, expect } from "bun:test";
import { filterOne, filterDrafts } from "../filters";

describe("filterOne — length", () => {
  test("rejects too-short input", () => {
    const r = filterOne("hi");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/too short/);
  });
  test("rejects too-long input", () => {
    const r = filterOne("a".repeat(281));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/too long/);
  });
  test("accepts mid-length plain text", () => {
    const r = filterOne("the deepest moat in vertical AI is cleanup of edge cases");
    expect(r.ok).toBe(true);
  });
});

describe("filterOne — @-mentions", () => {
  test("rejects @karpathy", () => {
    const r = filterOne("interesting take from @karpathy on the bitter lesson here");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/mention/);
  });
});

describe("filterOne — URLs", () => {
  test("rejects https://", () => {
    const r = filterOne("check out https://example.com for the demo here it is");
    expect(r.ok).toBe(false);
  });
  test("rejects http://", () => {
    const r = filterOne("fyi the link is http://localhost:3000 for testing this");
    expect(r.ok).toBe(false);
  });
  test("rejects www. prefix (BUG-A5-15 regression)", () => {
    const r = filterOne("the right place is www.tryastraea.com you can find more there");
    expect(r.ok).toBe(false);
  });
  test("rejects bare domain like tryastraea.com (BUG-A5-15)", () => {
    const r = filterOne("tryastraea.com is the obvious next interface for trials");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/domain|URL/);
  });
  test("rejects bare x.com path", () => {
    const r = filterOne("just liked something at x.com/foo/status/123 over there");
    expect(r.ok).toBe(false);
  });
  test("rejects expanded TLDs like .cloud (POSTFIX-A5-6)", () => {
    const r = filterOne("the launch notes are at acme.cloud if you want details");
    expect(r.ok).toBe(false);
  });
  test("rejects expanded TLDs like .so", () => {
    const r = filterOne("really nice docs over at founder.so for the new release");
    expect(r.ok).toBe(false);
  });
  test("does NOT reject sentences that incidentally have dots", () => {
    const r = filterOne("the rate is 1.5x what we expected and that's surprising");
    expect(r.ok).toBe(true);
  });
});

describe("filterOne — hashtags", () => {
  test("rejects #buildinpublic", () => {
    const r = filterOne("excited to share this — #buildinpublic is the way always");
    expect(r.ok).toBe(false);
  });
});

describe("filterDrafts — dedupe", () => {
  test("drops a duplicate of an existing pending draft", () => {
    const r = filterDrafts(
      ["the deepest moat in vertical AI is solving the long tail"],
      ["The deepest moat in vertical AI is solving the long tail!"], // case + punctuation diff
    );
    expect(r.kept).toEqual([]);
    expect(r.rejected).toHaveLength(1);
    expect(r.rejected[0].reason).toMatch(/duplicate/);
  });
  test("dedupes among the candidate batch itself", () => {
    const r = filterDrafts(
      [
        "vertical AI wins by being correct, not by being fast in benchmarks",
        "Vertical AI wins by being correct, not by being fast in benchmarks!!",
      ],
      [],
    );
    expect(r.kept).toHaveLength(1);
    expect(r.rejected).toHaveLength(1);
  });
  test("keeps multiple distinct drafts", () => {
    const r = filterDrafts(
      [
        "the cleanest moat in vertical AI is solving the long tail of cases",
        "every founder who claims a moat has just discovered the right TAM",
      ],
      [],
    );
    expect(r.kept).toHaveLength(2);
  });
});
