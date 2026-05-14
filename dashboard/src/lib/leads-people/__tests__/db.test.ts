import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsPeopleDb } from "../db";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "leads-people-db-"));
  dbPath = join(dir, "leads.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("openLeadsPeopleDb migrations", () => {
  test("creates all 6 leads-people tables on first open", () => {
    const db = openLeadsPeopleDb(dbPath);
    const tables = db.listTables();
    expect(tables).toEqual(
      expect.arrayContaining([
        "company",
        "person",
        "person_field_source",
        "person_event",
        "profile_change_log",
        "leads_people_watermark",
      ]),
    );
    db.close();
  });

  test("is idempotent — second open is a no-op", () => {
    openLeadsPeopleDb(dbPath).close();
    const db = openLeadsPeopleDb(dbPath);
    expect(db.listTables()).toEqual(
      expect.arrayContaining([
        "company",
        "person",
        "person_field_source",
        "person_event",
        "profile_change_log",
        "leads_people_watermark",
      ]),
    );
    db.close();
  });

  test("coexists with the existing leads table on a shared DB file", () => {
    // Real openclaw shares one leads.sqlite across LeadsDb + LeadsPeopleDb.
    // Opening LeadsPeopleDb on a path that already has a `leads` table must
    // not blow up or drop existing data.
    const Database = require("better-sqlite3");
    const seed = new Database(dbPath);
    seed.exec(
      `CREATE TABLE leads (id TEXT PRIMARY KEY); INSERT INTO leads (id) VALUES ('preexisting');`,
    );
    seed.close();

    const db = openLeadsPeopleDb(dbPath);
    expect(db.listTables()).toEqual(expect.arrayContaining(["leads", "company"]));

    // Confirm the seeded row survives.
    const Database2 = require("better-sqlite3");
    const ck = new Database2(dbPath);
    const row = ck.prepare("SELECT id FROM leads").get() as { id: string };
    expect(row.id).toBe("preexisting");
    ck.close();
    db.close();
  });
});

describe("company upsert + read", () => {
  test("inserts a company by domain and reads it back", () => {
    const db = openLeadsPeopleDb(dbPath);
    const id = db.upsertCompany({
      name: "FinalDose",
      domain: "finaldose.com",
      category: "biotech",
      stage: "series-a",
      hq: "Boston, MA",
      headcount: 85,
    });
    const got = db.getCompanyById(id);
    expect(got?.name).toBe("FinalDose");
    expect(got?.domain).toBe("finaldose.com");
    expect(got?.category).toBe("biotech");
    expect(got?.headcount).toBe(85);
    db.close();
  });

  test("upserting the same domain returns the same id and merges fields", () => {
    const db = openLeadsPeopleDb(dbPath);
    const id1 = db.upsertCompany({ domain: "finaldose.com", name: "FinalDose" });
    const id2 = db.upsertCompany({
      domain: "finaldose.com",
      name: "FinalDose Inc.",
      stage: "series-a",
    });
    expect(id2).toBe(id1);
    const got = db.getCompanyById(id1);
    expect(got?.name).toBe("FinalDose Inc.");
    expect(got?.stage).toBe("series-a");
    db.close();
  });

  test("findCompanyByDomain matches case-insensitively", () => {
    const db = openLeadsPeopleDb(dbPath);
    db.upsertCompany({ domain: "FinalDose.com", name: "FinalDose" });
    expect(db.findCompanyByDomain("finaldose.com")?.name).toBe("FinalDose");
    expect(db.findCompanyByDomain("FINALDOSE.COM")?.name).toBe("FinalDose");
    db.close();
  });
});

describe("person upsert + read", () => {
  test("inserts a person with company_id and reads back JSON arrays", () => {
    const db = openLeadsPeopleDb(dbPath);
    const companyId = db.upsertCompany({
      domain: "finaldose.com",
      name: "FinalDose",
    });
    const id = db.upsertPerson({
      companyId,
      name: "Maya Chen",
      title: "VP Clinical Operations",
      emails: ["maya.chen@finaldose.com", "maya@mayachen.io"],
      phones: ["+1 617-555-0184"],
      linkedin: "/in/mayachenrx",
    });
    const got = db.getPersonById(id);
    expect(got?.name).toBe("Maya Chen");
    expect(got?.emails).toEqual(["maya.chen@finaldose.com", "maya@mayachen.io"]);
    expect(got?.phones).toEqual(["+1 617-555-0184"]);
    expect(got?.companyId).toBe(companyId);
    db.close();
  });

  test("findPersonByEmail matches any email in the array", () => {
    const db = openLeadsPeopleDb(dbPath);
    const companyId = db.upsertCompany({
      domain: "finaldose.com",
      name: "FinalDose",
    });
    db.upsertPerson({
      companyId,
      name: "Maya Chen",
      emails: ["maya.chen@finaldose.com", "maya@mayachen.io"],
    });
    expect(db.findPersonByEmail("maya@mayachen.io")?.name).toBe("Maya Chen");
    expect(db.findPersonByEmail("MAYA.CHEN@finaldose.com")?.name).toBe(
      "Maya Chen",
    );
    expect(db.findPersonByEmail("nobody@x.com")).toBeNull();
    db.close();
  });

  test("listPeopleForCompany returns rows for a company in last_touch order", () => {
    const db = openLeadsPeopleDb(dbPath);
    const co = db.upsertCompany({ domain: "finaldose.com", name: "FinalDose" });
    db.upsertPerson({ companyId: co, name: "A", emails: ["a@x.com"], lastTouchAt: 100 });
    db.upsertPerson({ companyId: co, name: "B", emails: ["b@x.com"], lastTouchAt: 300 });
    db.upsertPerson({ companyId: co, name: "C", emails: ["c@x.com"], lastTouchAt: 200 });
    const rows = db.listPeopleForCompany(co);
    expect(rows.map((r) => r.name)).toEqual(["B", "C", "A"]);
    db.close();
  });
});

describe("provenance + events + change log", () => {
  test("recordFieldSource writes a provenance row readable by listFieldSources", () => {
    const db = openLeadsPeopleDb(dbPath);
    const co = db.upsertCompany({ domain: "finaldose.com", name: "FinalDose" });
    const p = db.upsertPerson({ companyId: co, name: "Maya", emails: ["m@finaldose.com"] });
    db.recordFieldSource({
      personId: p,
      field: "phones[0]",
      value: "+1 617-555-0184",
      sourceKind: "email",
      sourceRef: "ol-msg-42",
      confidence: 0.9,
      observedAt: 1700000000,
    });
    const rows = db.listFieldSources(p);
    expect(rows.length).toBe(1);
    expect(rows[0].sourceKind).toBe("email");
    expect(rows[0].confidence).toBe(0.9);
    db.close();
  });

  test("recordPersonEvent + listPersonEvents return chronological rows", () => {
    const db = openLeadsPeopleDb(dbPath);
    const co = db.upsertCompany({ domain: "finaldose.com", name: "FinalDose" });
    const p = db.upsertPerson({ companyId: co, name: "Maya", emails: ["m@finaldose.com"] });
    db.recordPersonEvent({
      personId: p,
      companyId: co,
      kind: "email",
      summary: "Re: pilot scope",
      sourceKind: "email",
      sourceRef: "ol-1",
      at: 100,
    });
    db.recordPersonEvent({
      personId: p,
      companyId: co,
      kind: "meeting",
      summary: "FinalDose × Astraea",
      sourceKind: "granola",
      sourceRef: "doc-1",
      at: 200,
    });
    const events = db.listPersonEvents(p, { limit: 10 });
    expect(events.map((e) => e.kind)).toEqual(["meeting", "email"]); // newest first
    db.close();
  });

  test("recordProfileChange + listProfileChanges return changes for a company", () => {
    const db = openLeadsPeopleDb(dbPath);
    const co = db.upsertCompany({ domain: "finaldose.com", name: "FinalDose" });
    const p = db.upsertPerson({ companyId: co, name: "Maya", emails: ["m@finaldose.com"] });
    db.recordProfileChange({
      personId: p,
      companyId: co,
      field: "title",
      prev: "Senior Biometrician",
      next: "Head of Biometrics",
      sourceKind: "linkedin",
      sourceRef: "li-update-1",
      at: 500,
    });
    const changes = db.listProfileChanges({ companyId: co, limit: 5 });
    expect(changes.length).toBe(1);
    expect(changes[0].field).toBe("title");
    expect(changes[0].next).toBe("Head of Biometrics");
    db.close();
  });
});

describe("source watermark", () => {
  test("get + set per source_kind", () => {
    const db = openLeadsPeopleDb(dbPath);
    expect(db.getWatermark("email")).toBeNull();
    db.setWatermark("email", 100);
    expect(db.getWatermark("email")).toBe(100);
    db.setWatermark("granola", 50);
    expect(db.getWatermark("granola")).toBe(50);
    expect(db.getWatermark("email")).toBe(100);
    db.close();
  });

  test("setWatermark only advances forward (strict-monotonic)", () => {
    const db = openLeadsPeopleDb(dbPath);
    db.setWatermark("email", 100);
    db.setWatermark("email", 50); // backward — must be ignored
    expect(db.getWatermark("email")).toBe(100);
    db.close();
  });
});
