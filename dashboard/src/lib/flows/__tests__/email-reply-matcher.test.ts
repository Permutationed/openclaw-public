import { test, expect, describe, mock } from "bun:test";

import { emailReplyMatcherFlow } from "../email-reply-matcher";

describe("emailReplyMatcherFlow", () => {
  test("returns a well-formed FlowResult on success", async () => {
    const runReplyMatcher = mock(async () => ({
      scanned: 7,
      matched: 2,
      campaignsTouched: ["acme-launch", "beta-outreach"],
    }));

    const result = await emailReplyMatcherFlow({}, { runReplyMatcher });

    expect(runReplyMatcher).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    expect(typeof result.startedAt).toBe("string");
    expect(typeof result.finishedAt).toBe("string");
    expect(typeof result.durationMs).toBe("number");
    expect(Array.isArray(result.steps)).toBe(true);
    expect(result.steps.length).toBeGreaterThan(0);
    expect(result.steps[0]!.label).toBe("reply matcher sweep");
    expect(result.steps[0]!.ok).toBe(true);
    expect(result.data).toEqual({
      scanned: 7,
      matched: 2,
      campaignsTouched: ["acme-launch", "beta-outreach"],
    });
  });

  test("returns ok:false but does not throw if the matcher rejects", async () => {
    const runReplyMatcher = mock(async () => {
      throw new Error("boom");
    });

    const result = await emailReplyMatcherFlow({}, { runReplyMatcher });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("boom");
    expect(result.steps.some((s) => !s.ok)).toBe(true);
  });
});
