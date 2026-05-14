/**
 * BUG_AUDIT regression tests for leads-people/db.ts.
 * Covers: #021, #022, #099, #100, #101, #139.
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsPeopleDb, LeadsPeopleDb } from "../db";

let dir: string;
let db: LeadsPeopleDb;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lp-bug-"));
  db = openLeadsPeopleDb(join(dir, "leads.sqlite"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("BUG_AUDIT #021 — upsertPerson is idempotent by (company_id, email)", () => {
  test("two upserts with the same email + company collapse to one row", () => {
    const companyId = db.upsertCompany({ domain: "finaldose.com" });
    const id1 = db.upsertPerson({
      companyId,
      name: "Maya Chen",
      emails: ["maya.chen@finaldose.com"],
    });
    const id2 = db.upsertPerson({
      companyId,
      name: "Maya Chen",
      emails: ["maya.chen@finaldose.com"],
    });
    expect(id1).toBe(id2);
    expect(db.listPeopleForCompany(companyId)).toHaveLength(1);
  });

  test("upsert with explicit id still wins identity over the email lookup", () => {
    const companyId = db.upsertCompany({ domain: "x.com" });
    const idA = db.upsertPerson({
      id: "my-stable-id",
      companyId,
      name: "Alice",
      emails: ["a@x.com"],
    });
    expect(idA).toBe("my-stable-id");
    const idB = db.upsertPerson({
      id: "my-stable-id",
      companyId,
      name: "Alice",
      emails: ["a@x.com"],
    });
    expect(idB).toBe("my-stable-id");
  });
});

describe("BUG_AUDIT #022 — email match is scoped to the company at the DB layer", () => {
  test("same email across companies yields two distinct person rows", () => {
    const c1 = db.upsertCompany({ domain: "a.com" });
    const c2 = db.upsertCompany({ domain: "b.com" });
    const p1 = db.upsertPerson({
      companyId: c1,
      name: "Sam",
      emails: ["sam@shared.com"],
    });
    const p2 = db.upsertPerson({
      companyId: c2,
      name: "Sam",
      emails: ["sam@shared.com"],
    });
    expect(p1).not.toBe(p2);
    expect(db.listPeopleForCompany(c1)).toHaveLength(1);
    expect(db.listPeopleForCompany(c2)).toHaveLength(1);
  });
});

describe("BUG_AUDIT #099 — company upsert is race-safe", () => {
  test("repeat upsertCompany on the same domain returns the same id without throwing", () => {
    const id1 = db.upsertCompany({ domain: "race.com", name: "R1" });
    const id2 = db.upsertCompany({ domain: "race.com", name: "R2" });
    const id3 = db.upsertCompany({ domain: "race.com", category: "biotech" });
    expect(id1).toBe(id2);
    expect(id2).toBe(id3);
    const row = db.findCompanyByDomain("race.com");
    expect(row?.name).toBe("R2"); // latest non-null name wins via COALESCE
    expect(row?.category).toBe("biotech");
  });
});

describe("BUG_AUDIT #100 — null source_ref does not defeat event dedupe", () => {
  test("two events with same (person, kind, source_kind) but null source_ref are deduped", () => {
    const c = db.upsertCompany({ domain: "c.com" });
    const p = db.upsertPerson({ companyId: c, name: "Eve", emails: ["e@c.com"] });
    const ins1 = db.recordPersonEvent({
      personId: p,
      companyId: c,
      kind: "voice",
      summary: "from voice memo",
      sourceKind: "voice",
      sourceRef: null,
      at: 1700000000,
    });
    const ins2 = db.recordPersonEvent({
      personId: p,
      companyId: c,
      kind: "voice",
      summary: "from voice memo",
      sourceKind: "voice",
      sourceRef: null,
      at: 1700000000,
    });
    expect(ins1).toBe(true);
    expect(ins2).toBe(false);
    expect(db.listPersonEvents(p)).toHaveLength(1);
  });

  test("differing at-timestamps with null source_ref are NOT deduped", () => {
    const c = db.upsertCompany({ domain: "c.com" });
    const p = db.upsertPerson({ companyId: c, name: "Eve", emails: ["e@c.com"] });
    db.recordPersonEvent({
      personId: p,
      companyId: c,
      kind: "voice",
      summary: "first",
      sourceKind: "voice",
      sourceRef: null,
      at: 1,
    });
    db.recordPersonEvent({
      personId: p,
      companyId: c,
      kind: "voice",
      summary: "second",
      sourceKind: "voice",
      sourceRef: null,
      at: 2,
    });
    expect(db.listPersonEvents(p)).toHaveLength(2);
  });
});

describe("BUG_AUDIT #101 — partitioned watermarks are per-(source_kind, partition)", () => {
  test("setting a partition's watermark does not affect another", () => {
    db.setPartitionedWatermark("email", "alice@x.com", 1000);
    db.setPartitionedWatermark("email", "bob@y.com", 500);
    expect(db.getPartitionedWatermark("email", "alice@x.com")).toBe(1000);
    expect(db.getPartitionedWatermark("email", "bob@y.com")).toBe(500);
    expect(db.getPartitionedWatermark("email", "carol@z.com")).toBeNull();
  });

  test("strict-monotonic — a stale lower value cannot move the cursor backward", () => {
    db.setPartitionedWatermark("email", "x", 500);
    db.setPartitionedWatermark("email", "x", 100);
    expect(db.getPartitionedWatermark("email", "x")).toBe(500);
  });

  test("listPartitionedWatermarks returns all partitions for the source", () => {
    db.setPartitionedWatermark("email", "a", 1);
    db.setPartitionedWatermark("email", "b", 2);
    const all = db.listPartitionedWatermarks("email");
    expect(all).toEqual([
      { partition: "a", lastAt: 1 },
      { partition: "b", lastAt: 2 },
    ]);
  });
});

describe("BUG_AUDIT #139 — recordPersonEvent returns inserted/duplicate", () => {
  test("returns true on first insert, false on duplicate", () => {
    const c = db.upsertCompany({ domain: "x.com" });
    const p = db.upsertPerson({ companyId: c, name: "X", emails: ["x@x.com"] });
    const r1 = db.recordPersonEvent({
      personId: p,
      companyId: c,
      kind: "email",
      summary: "s",
      sourceKind: "email",
      sourceRef: "ref-1",
      at: 1,
    });
    const r2 = db.recordPersonEvent({
      personId: p,
      companyId: c,
      kind: "email",
      summary: "s",
      sourceKind: "email",
      sourceRef: "ref-1",
      at: 1,
    });
    expect(r1).toBe(true);
    expect(r2).toBe(false);
  });
});
