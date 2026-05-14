/**
 * BUG_AUDIT regression tests for leads-people/sources/email.ts.
 * Covers: #023 (paginate backlog), #101 (per-account watermarks), #022
 * (cross-company email no longer silently merges).
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsDb, type LeadsDb } from "@/lib/leads/db";
import { openLeadsPeopleDb, type LeadsPeopleDb } from "../db";
import { runEmailSync } from "../sources/email";
import type { LeadRow } from "@/lib/leads/types";

let dir: string;
let leadsDb: LeadsDb;
let peopleDb: LeadsPeopleDb;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lp-email-sync-"));
  leadsDb = openLeadsDb(join(dir, "leads.sqlite"));
  peopleDb = openLeadsPeopleDb(join(dir, "people.sqlite"));
});
afterEach(() => {
  leadsDb.close();
  peopleDb.close();
  rmSync(dir, { recursive: true, force: true });
});

function makeLead(i: number, overrides: Partial<LeadRow> = {}): LeadRow {
  const ts = new Date(2026, 0, 1, 0, i).toISOString();
  return {
    id: overrides.id ?? `lead_${i}`,
    outlookMessageId: overrides.outlookMessageId ?? `omsg_${i}`,
    outlookThreadId: null,
    receivedAt: overrides.receivedAt ?? ts,
    fromName: `Sender ${i}`,
    fromEmail: overrides.fromEmail ?? `sender${i}@finaldose.com`,
    fromDomain: overrides.fromDomain ?? "finaldose.com",
    toEmails: ["owner@astraea.example"],
    subject: `s${i}`,
    bodyText: `body ${i}`,
    category: overrides.category ?? "biotech",
    confidence: 0.9,
    rationale: "ok",
    draftReply: null,
    enrichmentJson: null,
    action: "pending",
    actedAt: null,
    sentMessageId: null,
    targetInbox: overrides.targetInbox ?? "owner@astraea.example",
    createdAt: ts,
    outlookDraftId: null,
    outlookDraftedAt: null,
  };
}

describe("BUG_AUDIT #023 — runEmailSync paginates beyond 500 rows", () => {
  test("processes a 700-row in-scope backlog in a single call", async () => {
    for (let i = 0; i < 700; i += 1) {
      leadsDb.insertLead(makeLead(i));
    }
    const r = await runEmailSync(leadsDb, peopleDb, { pageSize: 200, cap: 5_000 });
    // Each lead has a unique fromEmail so we expect 700 distinct people
    // (one per email; same domain → one company).
    expect(r.processed).toBe(700);
    expect(peopleDb.listCompanies()).toHaveLength(1);
    expect(peopleDb.listPeopleForCompany(peopleDb.listCompanies()[0]!.id)).toHaveLength(700);
  });

  test("respects the cap to avoid OOM on a runaway backlog", async () => {
    for (let i = 0; i < 1500; i += 1) {
      leadsDb.insertLead(makeLead(i));
    }
    const r = await runEmailSync(leadsDb, peopleDb, { pageSize: 100, cap: 500 });
    expect(r.processed).toBe(500);
  });
});

describe("BUG_AUDIT #101 — per-account watermarks let a fast inbox not stall a slow one", () => {
  test("processes only forward rows per partition", async () => {
    // Inbox A has rows 0..9 (older). Inbox B has rows 100..109 (newer).
    for (let i = 0; i < 10; i += 1) {
      leadsDb.insertLead(makeLead(i, { targetInbox: "a@x.com", fromEmail: `a${i}@a.com`, fromDomain: "a.com" }));
    }
    for (let i = 100; i < 110; i += 1) {
      leadsDb.insertLead(makeLead(i, { targetInbox: "b@x.com", fromEmail: `b${i}@b.com`, fromDomain: "b.com" }));
    }
    // First sync: process everything.
    const first = await runEmailSync(leadsDb, peopleDb);
    expect(first.processed).toBe(20);
    // Per-partition watermarks should both be set.
    const wmA = peopleDb.getPartitionedWatermark("email", "a@x.com");
    const wmB = peopleDb.getPartitionedWatermark("email", "b@x.com");
    expect(wmA).toBeGreaterThan(0);
    expect(wmB).toBeGreaterThan(0);
    expect(wmB).toBeGreaterThan(wmA!); // B is newer

    // Second sync: nothing new — should process zero.
    const second = await runEmailSync(leadsDb, peopleDb);
    expect(second.processed).toBe(0);
  });
});

describe("BUG_AUDIT #022 — cross-company same-email senders get distinct rows", () => {
  test("two leads with the same email under different fromDomains create two people", async () => {
    leadsDb.insertLead(makeLead(1, { fromEmail: "shared@a.com", fromDomain: "a.com" }));
    leadsDb.insertLead(makeLead(2, { fromEmail: "shared@a.com", fromDomain: "b.com" }));
    const r = await runEmailSync(leadsDb, peopleDb);
    expect(r.processed).toBe(2);
    const companies = peopleDb.listCompanies();
    expect(companies).toHaveLength(2);
    // Each company should have its own person row.
    for (const c of companies) {
      expect(peopleDb.listPeopleForCompany(c.id)).toHaveLength(1);
    }
  });
});
