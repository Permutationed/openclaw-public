import { test, expect, describe } from "bun:test";
import { selectWithdrawCandidates } from "@/lib/linkedin-bot/withdraw";
import type { AcceptanceState } from "@/lib/linkedin-bot/acceptance";
import type { AutoWithdrawRules } from "@/lib/linkedin-bot/auto-withdraw-rules";

const NOW_MS = Date.parse("2026-05-04T12:00:00.000Z");

const RULES_BASE: AutoWithdrawRules = {
  enabled: true,
  pendingDaysThreshold: 21,
  requireNoProfileActivityDays: 0,
  requireNoProfileViewedYou: false,
  sweepFrequencyHours: 6,
  updatedAt: "2026-05-01T00:00:00.000Z",
};

function pendingEntry(
  url: string,
  ageDays: number,
  extras: Record<string, unknown> = {},
): AcceptanceState["perTarget"][string] {
  return {
    slug: "test",
    name: "x",
    profileUrl: url,
    lastStatus: "pending",
    firstSeenPendingAt: new Date(NOW_MS - ageDays * 86400000).toISOString(),
    lastSeenAt: new Date(NOW_MS).toISOString(),
    ...extras,
  } as AcceptanceState["perTarget"][string];
}

describe("BUG_AUDIT #031: rule fields are enforced", () => {
  test("requireNoProfileActivityDays excludes rows with recent lastActivityAt", () => {
    const state: AcceptanceState = {
      perTarget: {
        "https://www.linkedin.com/in/recent-active": pendingEntry(
          "https://www.linkedin.com/in/recent-active",
          30,
          { lastActivityAt: new Date(NOW_MS - 5 * 86400000).toISOString() },
        ),
      },
      pendingDigest: [],
    };
    const rules: AutoWithdrawRules = {
      ...RULES_BASE,
      requireNoProfileActivityDays: 14,
    };
    expect(selectWithdrawCandidates(state, rules, NOW_MS)).toEqual([]);
  });

  test("requireNoProfileActivityDays admits rows with old lastActivityAt", () => {
    const state: AcceptanceState = {
      perTarget: {
        "https://www.linkedin.com/in/old-active": pendingEntry(
          "https://www.linkedin.com/in/old-active",
          30,
          { lastActivityAt: new Date(NOW_MS - 30 * 86400000).toISOString() },
        ),
      },
      pendingDigest: [],
    };
    const rules: AutoWithdrawRules = {
      ...RULES_BASE,
      requireNoProfileActivityDays: 14,
    };
    const got = selectWithdrawCandidates(state, rules, NOW_MS);
    expect(got.length).toBe(1);
  });

  test("requireNoProfileActivityDays no-op when lastActivityAt is missing (no signal = safe to withdraw)", () => {
    const state: AcceptanceState = {
      perTarget: {
        "https://www.linkedin.com/in/no-signal": pendingEntry(
          "https://www.linkedin.com/in/no-signal",
          30,
        ),
      },
      pendingDigest: [],
    };
    const rules: AutoWithdrawRules = {
      ...RULES_BASE,
      requireNoProfileActivityDays: 14,
    };
    const got = selectWithdrawCandidates(state, rules, NOW_MS);
    expect(got.length).toBe(1);
  });

  test("requireNoProfileViewedYou excludes rows flagged as viewedYou", () => {
    const state: AcceptanceState = {
      perTarget: {
        "https://www.linkedin.com/in/viewed-you": pendingEntry(
          "https://www.linkedin.com/in/viewed-you",
          30,
          { viewedYouAt: new Date(NOW_MS - 1 * 86400000).toISOString() },
        ),
        "https://www.linkedin.com/in/not-viewed": pendingEntry(
          "https://www.linkedin.com/in/not-viewed",
          30,
        ),
      },
      pendingDigest: [],
    };
    const rules: AutoWithdrawRules = {
      ...RULES_BASE,
      requireNoProfileViewedYou: true,
    };
    const got = selectWithdrawCandidates(state, rules, NOW_MS);
    expect(got.length).toBe(1);
    expect(got[0]!.profileUrl).toBe("https://www.linkedin.com/in/not-viewed");
  });
});
