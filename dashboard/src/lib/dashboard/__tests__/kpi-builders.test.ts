import { describe, expect, it } from "vitest";
import { buildClickableKpis } from "@/lib/dashboard/kpi-builders";

describe("buildClickableKpis", () => {
  it("returns exactly 4 cards in the documented order", () => {
    const out = buildClickableKpis({
      cost: { last24h:{usd:3.42,count:120}, last7d:{usd:18.4,count:540}, last30d:{usd:74.2,count:2100}, total:{usd:1247,count:18000} },
      email: { toReply: 7, sent24h: 142, sentTotal: 8427, hitRatePct: 18 },
      linkedin: { toHandle: 12, pending: 47, sent24h: 38, acceptRatePct: 24 },
      code: { locAdded: 1247, locDeleted: 382, commits24h: 14, prsMerged7d: 6, streakDays: 47 },
    });
    expect(out.map((k) => k.id)).toEqual(["api-cost", "emails", "linkedin", "code-shipped"]);
  });

  it("api-cost cycles 4 modes (24H, WEEK, MONTH, TOTAL)", () => {
    const [cost] = buildClickableKpis(stub());
    expect(cost.modes.map((m) => m.mode)).toEqual(["24H", "WEEK", "MONTH", "TOTAL"]);
  });

  it("emails cycles 4 modes (TO REPLY, SENT · 24H, SENT TOTAL, HIT RATE)", () => {
    const out = buildClickableKpis(stub());
    expect(out[1].modes.map((m) => m.mode)).toEqual([
      "TO REPLY", "SENT · 24H", "SENT TOTAL", "HIT RATE",
    ]);
  });

  it("linkedin cycles 4 modes (TO HANDLE, PENDING, SENT, ACCEPT RATE)", () => {
    const out = buildClickableKpis(stub());
    expect(out[2].modes.map((m) => m.mode)).toEqual([
      "TO HANDLE", "PENDING", "SENT", "ACCEPT RATE",
    ]);
  });

  it("code-shipped cycles 4 modes (LOC · 24H, COMMITS · 24H, PRs · 7D, STREAK)", () => {
    const out = buildClickableKpis(stub());
    expect(out[3].modes.map((m) => m.mode)).toEqual([
      "LOC · 24H", "COMMITS · 24H", "PRs · 7D", "STREAK",
    ]);
  });

  it("formats api-cost 24H value with $ prefix and 2 decimals", () => {
    const out = buildClickableKpis(stub());
    expect(out[0].modes[0].value).toBe("$3.42");
  });
});

function stub() {
  return {
    cost: { last24h:{usd:3.42,count:120}, last7d:{usd:18.4,count:540}, last30d:{usd:74.2,count:2100}, total:{usd:1247,count:18000} },
    email: { toReply: 7, sent24h: 142, sentTotal: 8427, hitRatePct: 18 },
    linkedin: { toHandle: 12, pending: 47, sent24h: 38, acceptRatePct: 24 },
    code: { locAdded: 1247, locDeleted: 382, commits24h: 14, prsMerged7d: 6, streakDays: 47 },
  };
}
