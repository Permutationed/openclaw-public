import { describe, test, expect } from "vitest";
import {
  leadToSourceItem,
  isInScope,
  extractPeopleFromEmailItem,
} from "../sources/email";
import type { LeadRow } from "@/lib/leads/types";

function lead(overrides: Partial<LeadRow> = {}): LeadRow {
  return {
    id: "lead_1",
    outlookMessageId: "ol-1",
    outlookThreadId: null,
    receivedAt: "2026-05-01T12:00:00.000Z",
    fromName: "Maya Chen",
    fromEmail: "maya.chen@finaldose.com",
    fromDomain: "finaldose.com",
    toEmails: ["owner@astraea.example"],
    subject: "Pilot scope",
    bodyText:
      "Hi Josh, attached is the proposed pilot scope.\n\n--\nDr. Maya Chen\nVP Clinical Operations\nFinalDose\n+1 617-555-0184",
    category: "biotech",
    confidence: 0.9,
    rationale: "deal track",
    draftReply: null,
    enrichmentJson: JSON.stringify({ organization: "FinalDose" }),
    action: "pending",
    actedAt: null,
    sentMessageId: null,
    targetInbox: "owner@astraea.example",
    createdAt: "2026-05-01T12:00:00.000Z",
    ...overrides,
  };
}

describe("isInScope (deal-track filter)", () => {
  test.each([
    ["biotech", true],
    ["investor", true],
    ["customer-reply", true],
    ["recruiter", false],
    ["yc-peer", false],
    ["school", false],
    ["newsletter", false],
    ["system", false],
    ["spam", false],
    ["other-real", false], // explicit Q1 decision: deal-track only
  ])("category %s → in scope: %s", (category, expected) => {
    expect(isInScope(category as LeadRow["category"])).toBe(expected);
  });
});

describe("leadToSourceItem", () => {
  test("maps a lead into a SourceItem with sender as participant", () => {
    const item = leadToSourceItem(lead());
    expect(item.sourceKind).toBe("email");
    expect(item.sourceRef).toBe("ol-1");
    expect(item.participants[0]).toEqual({
      name: "Maya Chen",
      email: "maya.chen@finaldose.com",
    });
    expect(item.text).toContain("Pilot scope");
    expect(item.text).toContain("attached is the proposed");
  });

  test("uses receivedAt timestamp converted to unix seconds", () => {
    const item = leadToSourceItem(
      lead({ receivedAt: "2026-05-01T12:00:00.000Z" }),
    );
    expect(item.at).toBe(Math.floor(Date.parse("2026-05-01T12:00:00.000Z") / 1000));
  });
});

describe("extractPeopleFromEmailItem", () => {
  test("returns the sender as a person with email + companyDomain", () => {
    const item = leadToSourceItem(lead());
    const people = extractPeopleFromEmailItem(item, lead());
    expect(people).toHaveLength(1);
    expect(people[0].name).toBe("Maya Chen");
    expect(people[0].email).toBe("maya.chen@finaldose.com");
    expect(people[0].companyDomain).toBe("finaldose.com");
    expect(people[0].companyName).toBe("FinalDose"); // from Hunter enrichment
  });

  test("extracts phone number from signature in body", () => {
    const item = leadToSourceItem(lead());
    const people = extractPeopleFromEmailItem(item, lead());
    expect(people[0].phone).toContain("617");
    expect(people[0].phone).toContain("555");
    expect(people[0].phone).toContain("0184");
  });

  test("extracts title from signature line under sender name", () => {
    const item = leadToSourceItem(lead());
    const people = extractPeopleFromEmailItem(item, lead());
    expect(people[0].title).toBe("VP Clinical Operations");
  });

  test("returns empty when fromEmail is missing or fromDomain is empty", () => {
    const bad = lead({ fromEmail: "", fromDomain: "" });
    const item = leadToSourceItem(bad);
    expect(extractPeopleFromEmailItem(item, bad)).toEqual([]);
  });

  test("when no signature is present, sender still returns with no phone/title", () => {
    const noSig = lead({ bodyText: "Hi Josh, looks great. — Maya" });
    const item = leadToSourceItem(noSig);
    const people = extractPeopleFromEmailItem(item, noSig);
    expect(people).toHaveLength(1);
    expect(people[0].phone).toBeUndefined();
    expect(people[0].title).toBeUndefined();
  });
});
