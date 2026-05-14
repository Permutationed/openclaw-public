import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsDb, LeadsDb } from "@/lib/leads/db";
import type { LeadRow } from "@/lib/leads/types";
import { openLeadsPeopleDb, LeadsPeopleDb } from "../db";
import { runEmailSync } from "../sources/email";

let dir: string;
let dbPath: string;
let leadsDb: LeadsDb;
let peopleDb: LeadsPeopleDb;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lp-email-sync-"));
  dbPath = join(dir, "leads.sqlite");
  leadsDb = openLeadsDb(dbPath);
  peopleDb = openLeadsPeopleDb(dbPath);
});
afterEach(() => {
  peopleDb.close();
  leadsDb.close();
  rmSync(dir, { recursive: true, force: true });
});

function insertLead(overrides: Partial<LeadRow> & { id: string; outlookMessageId: string }): void {
  const base: LeadRow = {
    id: "lead_x",
    outlookMessageId: "ol-x",
    outlookThreadId: null,
    receivedAt: "2026-05-01T12:00:00.000Z",
    fromName: "Maya Chen",
    fromEmail: "maya.chen@finaldose.com",
    fromDomain: "finaldose.com",
    toEmails: ["owner@astraea.example"],
    subject: "Pilot scope",
    bodyText: "Body",
    category: "biotech",
    confidence: 0.9,
    rationale: "",
    draftReply: null,
    enrichmentJson: null,
    action: "pending",
    actedAt: null,
    sentMessageId: null,
    targetInbox: "owner@astraea.example",
    createdAt: "2026-05-01T12:00:00.000Z",
  };
  leadsDb.insertLead({ ...base, ...overrides });
}

describe("runEmailSync", () => {
  test("turns in-scope leads into people + companies", async () => {
    insertLead({ id: "l1", outlookMessageId: "ol-1" });
    const stats = await runEmailSync(leadsDb, peopleDb);
    expect(stats.processed).toBe(1);
    expect(stats.personsCreated).toBe(1);
    expect(peopleDb.findCompanyByDomain("finaldose.com")?.name).toBeDefined();
    expect(peopleDb.findPersonByEmail("maya.chen@finaldose.com")?.name).toBe(
      "Maya Chen",
    );
  });

  test("skips out-of-scope categories (recruiter / yc-peer / school)", async () => {
    insertLead({
      id: "l1",
      outlookMessageId: "ol-1",
      category: "recruiter",
      fromEmail: "r@recruit.com",
      fromDomain: "recruit.com",
    });
    insertLead({
      id: "l2",
      outlookMessageId: "ol-2",
      category: "yc-peer",
      fromEmail: "y@ycp.com",
      fromDomain: "ycp.com",
    });
    insertLead({
      id: "l3",
      outlookMessageId: "ol-3",
      category: "school",
      fromEmail: "s@school.edu",
      fromDomain: "school.edu",
    });
    const stats = await runEmailSync(leadsDb, peopleDb);
    expect(stats.personsCreated).toBe(0);
    expect(peopleDb.listCompanies()).toEqual([]);
  });

  test("is idempotent — running twice on the same leads creates each person once", async () => {
    insertLead({ id: "l1", outlookMessageId: "ol-1" });
    await runEmailSync(leadsDb, peopleDb);
    const second = await runEmailSync(leadsDb, peopleDb);
    expect(second.personsCreated).toBe(0);
    const company = peopleDb.findCompanyByDomain("finaldose.com");
    expect(peopleDb.listPeopleForCompany(company!.id)).toHaveLength(1);
  });

  test("respects the watermark — only processes leads received after it", async () => {
    insertLead({
      id: "l1",
      outlookMessageId: "ol-1",
      receivedAt: "2026-05-01T12:00:00.000Z",
    });
    insertLead({
      id: "l2",
      outlookMessageId: "ol-2",
      receivedAt: "2026-05-02T12:00:00.000Z",
      fromEmail: "raj@finaldose.com",
      fromName: "Raj Patel",
    });

    // First sweep — processes both, watermark advances to the latest.
    const r1 = await runEmailSync(leadsDb, peopleDb);
    expect(r1.processed).toBe(2);

    // Insert a third lead with a receivedAt BEFORE the watermark — should be ignored.
    insertLead({
      id: "l3",
      outlookMessageId: "ol-3",
      receivedAt: "2026-04-30T12:00:00.000Z",
      fromEmail: "old@finaldose.com",
      fromName: "Old Contact",
    });
    const r2 = await runEmailSync(leadsDb, peopleDb);
    expect(r2.processed).toBe(0);
    expect(peopleDb.findPersonByEmail("old@finaldose.com")).toBeNull();
  });
});
