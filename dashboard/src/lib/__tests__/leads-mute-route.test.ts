// dashboard/src/lib/__tests__/leads-mute-route.test.ts
//
// B-12: the /api/leads/mute POST handler stores arbitrary user-supplied
// regex patterns and matchesMute runs each one against every inbound
// sender on every sweep. A catastrophic-backtracking pattern can
// wedge the sweep loop, delaying or preventing classification of
// later mail. checkRegexComplexity is the structural validator that
// guards the persist step.
import { test, expect, describe } from "bun:test";
import { checkRegexComplexity } from "../../app/api/leads/mute/route";

describe("checkRegexComplexity (B-12)", () => {
  test("accepts a normal sender-shape regex", () => {
    expect(checkRegexComplexity("^do-not-reply@.*\\.com$").ok).toBe(true);
  });

  test("rejects pattern over 256 chars", () => {
    const long = "a".repeat(257);
    const r = checkRegexComplexity(long);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/too long/);
  });

  test("rejects nested-quantifier ReDoS form (a+)+", () => {
    const r = checkRegexComplexity("^(a+)+$");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/nested quantifier/i);
  });

  test("rejects nested-quantifier (.*)*", () => {
    const r = checkRegexComplexity("(.*)*");
    expect(r.ok).toBe(false);
  });

  test("rejects nested-quantifier (a{1,3})*", () => {
    const r = checkRegexComplexity("^(a{1,3})*$");
    expect(r.ok).toBe(false);
  });

  test("rejects > 6 quantifiers total", () => {
    const r = checkRegexComplexity("a*b*c*d*e*f*g*h*");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/too many quantifiers/);
  });

  test("non-string input is rejected", () => {
    const r = checkRegexComplexity(123 as unknown as string);
    expect(r.ok).toBe(false);
  });
});
