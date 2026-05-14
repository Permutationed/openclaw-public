// dashboard/src/lib/leads/__tests__/cost-ledger.test.ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsDb } from "../db";
import { calcCostUsd, recordBedrockUsage, dailyCapExceeded, DAILY_CAP_USD, startOfLocalDay } from "../cost-ledger";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "leads-cost-"));
  dbPath = join(dir, "leads.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("calcCostUsd", () => {
  it("haiku: 1k input + 1k output ≈ $0.005 ($0.001 in + $0.004 out)", () => {
    expect(calcCostUsd("us.anthropic.claude-haiku-4-5", 1000, 1000)).toBeCloseTo(0.005, 4);
  });
  it("sonnet: 1k input + 1k output ≈ $0.018", () => {
    expect(calcCostUsd("us.anthropic.claude-sonnet-4-6", 1000, 1000)).toBeCloseTo(0.018, 3);
  });
  it("BUG-A2-11: unknown model uses Sonnet-class fallback (fail-CLOSED so cap still fires)", () => {
    // Previously returned 0 silently → cap never fired for new model IDs.
    // Now bills at the conservative Sonnet pricing and warns the operator.
    expect(calcCostUsd("unknown-model", 1000, 1000)).toBeCloseTo(0.018, 3);
  });
});

describe("recordBedrockUsage + dailyCapExceeded", () => {
  it("records usage and reports day spend", () => {
    const db = openLeadsDb(dbPath);
    recordBedrockUsage(db, { modelId: "us.anthropic.claude-haiku-4-5", inputTokens: 10_000, outputTokens: 2_000, surface: "leads-classifier" });
    const today = new Date().toISOString().slice(0, 10) + "T00:00:00.000Z";
    const sum = db.sumCostSince(today);
    expect(sum).toBeGreaterThan(0);
    db.close();
  });
  it(`dailyCapExceeded returns true when over $${DAILY_CAP_USD}`, () => {
    const db = openLeadsDb(dbPath);
    const today = startOfLocalDay(new Date()).toISOString();
    db.recordCost({ ts: today, modelId: "x", inputTokens: 0, outputTokens: 0, costUsd: DAILY_CAP_USD + 0.01, surface: "leads-classifier" });
    expect(dailyCapExceeded(db)).toBe(true);
    db.close();
  });
  it("dailyCapExceeded returns false when under cap", () => {
    const db = openLeadsDb(dbPath);
    expect(dailyCapExceeded(db)).toBe(false);
    db.close();
  });
});

describe("startOfLocalDay (BUG: UTC midnight cap reset at 4-7pm Pacific)", () => {
  it("with LEADS_TZ=America/Los_Angeles at 5pm Pacific, start-of-day is the same calendar day's 00:00 Pacific", () => {
    // 2026-05-03 17:00 Pacific = 2026-05-04 00:00 UTC (DST is in effect; PT = UTC-7).
    const fivePmPacificAsUtc = new Date(Date.UTC(2026, 4, 4, 0, 0, 0));
    process.env.LEADS_TZ = "America/Los_Angeles";
    try {
      const start = startOfLocalDay(fivePmPacificAsUtc);
      // start of that local day in Pacific = 2026-05-03 00:00 PT = 2026-05-03 07:00 UTC.
      expect(start.toISOString()).toBe("2026-05-03T07:00:00.000Z");
    } finally {
      delete process.env.LEADS_TZ;
    }
  });

  it("at 5pm Pacific, sum-since-startOfDay does NOT include yesterday's spend", () => {
    process.env.LEADS_TZ = "America/Los_Angeles";
    try {
      const db = openLeadsDb(dbPath);
      // Spend $4 yesterday (Pacific) — well within prior day in PT.
      // 2026-05-02 22:00 PT = 2026-05-03 05:00 UTC.
      db.recordCost({
        ts: "2026-05-03T05:00:00.000Z",
        modelId: "m",
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 4,
        surface: "leads-classifier",
      });
      // Spend $3 today (Pacific). 2026-05-03 09:00 PT = 2026-05-03 16:00 UTC.
      db.recordCost({
        ts: "2026-05-03T16:00:00.000Z",
        modelId: "m",
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 3,
        surface: "leads-classifier",
      });
      // At 5pm Pacific (= 2026-05-04 00:00 UTC), the cap window is the
      // local-Pacific day starting at 2026-05-03 07:00 UTC. Only the $3
      // entry counts.
      const fivePmPacific = new Date(Date.UTC(2026, 4, 4, 0, 0, 0));
      expect(dailyCapExceeded(db, fivePmPacific)).toBe(false);
      db.close();
    } finally {
      delete process.env.LEADS_TZ;
    }
  });
});
