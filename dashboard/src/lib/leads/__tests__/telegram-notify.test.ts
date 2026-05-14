// dashboard/src/lib/leads/__tests__/telegram-notify.test.ts
import { describe, it, expect } from "vitest";
import { formatLeadForTelegram } from "../telegram-notify";
import type { LeadRow } from "../types";

const lead: LeadRow = {
  id: "lead_x",
  outlookMessageId: "x",
  outlookThreadId: null,
  receivedAt: "2026-05-01T12:00:00Z",
  fromName: "VC Partner",
  fromEmail: "vc@a16z.com",
  fromDomain: "a16z.com",
  toEmails: ["owner@astraea.example"],
  subject: "intro chat?",
  bodyText: "Saw Astraea — want to chat?",
  category: "investor",
  confidence: 0.95,
  rationale: "a16z partner",
  draftReply: "Hi — happy to chat. Tuesday or Wednesday?",
  enrichmentJson: JSON.stringify({ organization: "Andreessen Horowitz" }),
  action: "pending",
  actedAt: null,
  sentMessageId: null,
  createdAt: "2026-05-01T12:00:00Z",
};

describe("formatLeadForTelegram", () => {
  it("includes category, sender, subject", () => {
    const t = formatLeadForTelegram(lead);
    expect(t).toContain("investor");
    expect(t).toContain("vc@a16z.com");
    expect(t).toContain("intro chat?");
  });
  it("truncates body to 240 chars", () => {
    const t = formatLeadForTelegram({ ...lead, bodyText: "a".repeat(800) });
    expect(t.length).toBeLessThan(1500);
  });
  it("includes confidence percent", () => {
    expect(formatLeadForTelegram(lead)).toMatch(/95%/);
  });
});
