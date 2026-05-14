import { test, expect } from "bun:test";
import {
  runWithdrawSweep,
  selectWithdrawCandidates,
} from "@/lib/linkedin-bot/withdraw";
import type { AcceptanceState } from "@/lib/linkedin-bot/acceptance";
import type { AutoWithdrawRules } from "@/lib/linkedin-bot/auto-withdraw-rules";

const NOW_MS = Date.parse("2026-05-04T12:00:00.000Z");

const ENABLED_RULES: AutoWithdrawRules = {
  enabled: true,
  pendingDaysThreshold: 21,
  requireNoProfileActivityDays: 14,
  requireNoProfileViewedYou: false,
  sweepFrequencyHours: 6,
  updatedAt: "2026-05-01T00:00:00.000Z",
};

const DISABLED_RULES: AutoWithdrawRules = {
  ...ENABLED_RULES,
  enabled: false,
};

function pending(
  url: string,
  ageDays: number,
  slug = "vc-april",
): AcceptanceState["perTarget"][string] {
  return {
    slug,
    name: "x",
    profileUrl: url,
    lastStatus: "pending",
    firstSeenPendingAt: new Date(NOW_MS - ageDays * 86400000).toISOString(),
    lastSeenAt: new Date(NOW_MS).toISOString(),
  };
}

function state(
  perTarget: Record<string, AcceptanceState["perTarget"][string]>,
): AcceptanceState {
  return { perTarget, pendingDigest: [] };
}

test("selectWithdrawCandidates returns empty when rules.enabled is false", () => {
  const s = state({
    "https://www.linkedin.com/in/a": pending(
      "https://www.linkedin.com/in/a",
      30,
    ),
  });
  expect(
    selectWithdrawCandidates(s, DISABLED_RULES, NOW_MS),
  ).toEqual([]);
});

test("selectWithdrawCandidates picks only pending rows older than threshold", () => {
  const s = state({
    "https://www.linkedin.com/in/old": pending(
      "https://www.linkedin.com/in/old",
      30,
    ),
    "https://www.linkedin.com/in/border": pending(
      "https://www.linkedin.com/in/border",
      21,
    ),
    "https://www.linkedin.com/in/young": pending(
      "https://www.linkedin.com/in/young",
      5,
    ),
  });
  const got = selectWithdrawCandidates(s, ENABLED_RULES, NOW_MS);
  // 30d AND 21d both qualify; 5d does not.
  expect(got.map((c) => c.profileUrl)).toEqual([
    "https://www.linkedin.com/in/old",
    "https://www.linkedin.com/in/border",
  ]);
});

test("selectWithdrawCandidates sorts oldest-first", () => {
  const s = state({
    "https://www.linkedin.com/in/a": pending(
      "https://www.linkedin.com/in/a",
      25,
    ),
    "https://www.linkedin.com/in/b": pending(
      "https://www.linkedin.com/in/b",
      40,
    ),
  });
  const got = selectWithdrawCandidates(s, ENABLED_RULES, NOW_MS);
  expect(got[0]?.profileUrl).toBe("https://www.linkedin.com/in/b");
  expect(got[1]?.profileUrl).toBe("https://www.linkedin.com/in/a");
});

test("selectWithdrawCandidates caps at 50 per cycle", () => {
  const perTarget: Record<string, AcceptanceState["perTarget"][string]> = {};
  for (let i = 0; i < 75; i += 1) {
    const url = `https://www.linkedin.com/in/p${i}`;
    perTarget[url] = pending(url, 30);
  }
  const got = selectWithdrawCandidates(state(perTarget), ENABLED_RULES, NOW_MS);
  // BUG-A-16: cap reduced from 50 to 10 to limit per-cycle blast radius.
  expect(got.length).toBe(10);
});

test("runWithdrawSweep early-exits on disabled rules", async () => {
  const r = await runWithdrawSweep({
    readRules: async () => DISABLED_RULES,
    readState: async () => state({}),
    withdraw: async () => ({ ok: true, found: true, dryRun: false }),
    setWithdrawn: async () => ({ ok: true, changed: true }),
    now: () => NOW_MS,
    evaluateCooldown: async () => ({ active: false, reason: null, detail: null, detectedAt: null, until: null, manuallyClearedAt: null }),
    sleep: async () => {},
  });
  expect(r.enabled).toBe(false);
  expect(r.attempted).toBe(0);
});

test("runWithdrawSweep attempts each candidate and counts withdrawn", async () => {
  const setCalls: string[] = [];
  const r = await runWithdrawSweep({
    readRules: async () => ENABLED_RULES,
    readState: async () =>
      state({
        "https://www.linkedin.com/in/a": pending(
          "https://www.linkedin.com/in/a",
          30,
        ),
        "https://www.linkedin.com/in/b": pending(
          "https://www.linkedin.com/in/b",
          25,
        ),
      }),
    withdraw: async () => ({ ok: true, found: true, dryRun: false }),
    setWithdrawn: async (slug, url) => {
      setCalls.push(`${slug}:${url}`);
      return { ok: true, changed: true };
    },
    now: () => NOW_MS,
    evaluateCooldown: async () => ({ active: false, reason: null, detail: null, detectedAt: null, until: null, manuallyClearedAt: null }),
    sleep: async () => {},
  });
  expect(r.attempted).toBe(2);
  expect(r.withdrawn).toBe(2);
  expect(setCalls.length).toBe(2);
});

test("runWithdrawSweep marks already-gone invites as withdrawn (sync)", async () => {
  const setReasons: string[] = [];
  const r = await runWithdrawSweep({
    readRules: async () => ENABLED_RULES,
    readState: async () =>
      state({
        "https://www.linkedin.com/in/a": pending(
          "https://www.linkedin.com/in/a",
          30,
        ),
      }),
    withdraw: async () => ({ ok: true, found: false, dryRun: false }),
    setWithdrawn: async (_slug, _url, reason) => {
      setReasons.push(reason ?? "");
      return { ok: true, changed: true };
    },
    now: () => NOW_MS,
    evaluateCooldown: async () => ({ active: false, reason: null, detail: null, detectedAt: null, until: null, manuallyClearedAt: null }),
    sleep: async () => {},
  });
  expect(r.skippedAlreadyGone).toBe(1);
  expect(r.withdrawn).toBe(0);
  expect(setReasons[0]).toContain("already-gone");
});

test("runWithdrawSweep counts errors when withdraw throws or returns ok:false", async () => {
  const r = await runWithdrawSweep({
    readRules: async () => ENABLED_RULES,
    readState: async () =>
      state({
        "https://www.linkedin.com/in/a": pending(
          "https://www.linkedin.com/in/a",
          30,
        ),
        "https://www.linkedin.com/in/b": pending(
          "https://www.linkedin.com/in/b",
          25,
        ),
      }),
    withdraw: async (opts) => {
      if (opts.profileUrl.endsWith("/a")) throw new Error("locked");
      return { ok: false, found: true, dryRun: false, error: "click failed" };
    },
    setWithdrawn: async () => ({ ok: true, changed: true }),
    now: () => NOW_MS,
    evaluateCooldown: async () => ({ active: false, reason: null, detail: null, detectedAt: null, until: null, manuallyClearedAt: null }),
    sleep: async () => {},
  });
  expect(r.errors).toBe(2);
  expect(r.withdrawn).toBe(0);
});
