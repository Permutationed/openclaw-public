import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsPeopleDb, LeadsPeopleDb } from "../db";
import { mergeSourceItems } from "../qwen-merge";
import type { SourceItem, ExtractedPerson } from "../qwen-merge";

let dir: string;
let db: LeadsPeopleDb;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lp-merge-"));
  db = openLeadsPeopleDb(join(dir, "leads.sqlite"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function fakeExtractor(map: Record<string, ExtractedPerson[]>) {
  return async (item: SourceItem) => map[item.sourceRef] ?? [];
}

const emailItem: SourceItem = {
  sourceKind: "email",
  sourceRef: "ol-msg-1",
  at: 1700000000,
  text: "...",
  participants: [{ name: "Maya Chen", email: "maya.chen@finaldose.com" }],
};

describe("mergeSourceItems", () => {
  test("empty items array makes no DB changes", async () => {
    const r = await mergeSourceItems(db, [], async () => []);
    expect(r.processed).toBe(0);
    expect(db.listCompanies()).toEqual([]);
  });

  test("single item with one extracted person creates company + person + event + provenance", async () => {
    const extract = fakeExtractor({
      "ol-msg-1": [
        {
          name: "Maya Chen",
          email: "maya.chen@finaldose.com",
          phone: "+1 617-555-0184",
          title: "VP Clinical Operations",
          companyName: "FinalDose",
          companyDomain: "finaldose.com",
          confidence: 0.9,
        },
      ],
    });
    const r = await mergeSourceItems(db, [emailItem], extract);

    expect(r.processed).toBe(1);
    expect(r.personsCreated).toBe(1);
    expect(r.eventsRecorded).toBe(1);

    const company = db.findCompanyByDomain("finaldose.com");
    expect(company?.name).toBe("FinalDose");

    const person = db.findPersonByEmail("maya.chen@finaldose.com");
    expect(person?.name).toBe("Maya Chen");
    expect(person?.title).toBe("VP Clinical Operations");
    expect(person?.phones).toContain("+1 617-555-0184");

    const sources = db.listFieldSources(person!.id);
    const sourceFields = sources.map((s) => s.field).sort();
    expect(sourceFields).toEqual(
      expect.arrayContaining(["emails", "phones", "title", "name"]),
    );
    sources.forEach((s) => expect(s.sourceKind).toBe("email"));

    const events = db.listPersonEvents(person!.id);
    expect(events).toHaveLength(1);
    expect(events[0].sourceRef).toBe("ol-msg-1");
  });

  test("re-processing the same item is idempotent — no duplicate events, no duplicate change log", async () => {
    const extract = fakeExtractor({
      "ol-msg-1": [
        {
          name: "Maya Chen",
          email: "maya.chen@finaldose.com",
          title: "VP Clinical Operations",
          companyDomain: "finaldose.com",
          confidence: 0.9,
        },
      ],
    });
    await mergeSourceItems(db, [emailItem], extract);
    const r2 = await mergeSourceItems(db, [emailItem], extract);

    expect(r2.personsCreated).toBe(0);
    // Same Qwen extraction → no field changes → no new change log rows
    expect(r2.changesLogged).toBe(0);

    const person = db.findPersonByEmail("maya.chen@finaldose.com");
    expect(db.listPersonEvents(person!.id)).toHaveLength(1);
    // Field sources still grow (two observations of same value), but the
    // profile_change_log should not — that's the user-visible "what changed"
    // surface and dupes there are noise.
    expect(db.listProfileChanges({ personId: person!.id }).length).toBeLessThanOrEqual(4);
  });

  test("title change in a later item logs prev → next in profile_change_log", async () => {
    const baseline = fakeExtractor({
      "ol-msg-1": [
        {
          name: "Maya Chen",
          email: "maya.chen@finaldose.com",
          title: "Senior Biometrician",
          companyDomain: "finaldose.com",
          confidence: 0.9,
        },
      ],
    });
    await mergeSourceItems(db, [emailItem], baseline);

    const update = fakeExtractor({
      "li-update-1": [
        {
          name: "Maya Chen",
          email: "maya.chen@finaldose.com",
          title: "Head of Biometrics",
          companyDomain: "finaldose.com",
          confidence: 0.95,
        },
      ],
    });
    const r2 = await mergeSourceItems(
      db,
      [
        {
          sourceKind: "linkedin",
          sourceRef: "li-update-1",
          at: 1700000100,
          text: "...",
          participants: [{ name: "Maya Chen" }],
        },
      ],
      update,
    );

    expect(r2.changesLogged).toBeGreaterThanOrEqual(1);
    const person = db.findPersonByEmail("maya.chen@finaldose.com");
    expect(person?.title).toBe("Head of Biometrics");

    const titleChanges = db
      .listProfileChanges({ personId: person!.id })
      .filter((c) => c.field === "title");
    expect(titleChanges).toHaveLength(1);
    expect(titleChanges[0].prev).toBe("Senior Biometrician");
    expect(titleChanges[0].next).toBe("Head of Biometrics");
    expect(titleChanges[0].sourceKind).toBe("linkedin");
  });

  test("adding a phone for the first time logs an 'added' change (prev null → next phone)", async () => {
    const initial = fakeExtractor({
      "ol-msg-1": [
        {
          name: "Maya Chen",
          email: "maya.chen@finaldose.com",
          companyDomain: "finaldose.com",
          confidence: 0.9,
        },
      ],
    });
    await mergeSourceItems(db, [emailItem], initial);

    const withPhone = fakeExtractor({
      "ol-msg-2": [
        {
          name: "Maya Chen",
          email: "maya.chen@finaldose.com",
          phone: "+1 617-555-0184",
          companyDomain: "finaldose.com",
          confidence: 0.85,
        },
      ],
    });
    await mergeSourceItems(
      db,
      [
        {
          sourceKind: "email",
          sourceRef: "ol-msg-2",
          at: 1700000050,
          text: "...",
          participants: [{ name: "Maya", email: "maya.chen@finaldose.com" }],
        },
      ],
      withPhone,
    );

    const person = db.findPersonByEmail("maya.chen@finaldose.com");
    const phoneChanges = db
      .listProfileChanges({ personId: person!.id })
      .filter((c) => c.field === "phones");
    expect(phoneChanges.length).toBeGreaterThanOrEqual(1);
    const added = phoneChanges.find((c) => c.next?.includes("617-555-0184"));
    expect(added).toBeDefined();
    expect(added?.prev).toBeFalsy();
  });

  test("multiple people in one item all get persisted under the right company", async () => {
    const item: SourceItem = {
      sourceKind: "granola",
      sourceRef: "granola-doc-1",
      at: 1700000000,
      text: "Maya, Raj attending FinalDose × Astraea sync",
      participants: [
        { name: "Maya Chen", email: "maya@finaldose.com" },
        { name: "Raj Patel", email: "raj@finaldose.com" },
      ],
    };
    const extract = fakeExtractor({
      "granola-doc-1": [
        {
          name: "Maya Chen",
          email: "maya@finaldose.com",
          companyDomain: "finaldose.com",
          confidence: 0.9,
        },
        {
          name: "Raj Patel",
          email: "raj@finaldose.com",
          title: "Head of Biometrics",
          companyDomain: "finaldose.com",
          confidence: 0.9,
        },
      ],
    });
    const r = await mergeSourceItems(db, [item], extract);
    expect(r.personsCreated).toBe(2);

    const company = db.findCompanyByDomain("finaldose.com");
    expect(db.listPeopleForCompany(company!.id)).toHaveLength(2);
  });

  test("person with no resolvable company domain is skipped (not stored)", async () => {
    const item: SourceItem = {
      sourceKind: "voice",
      sourceRef: "voice-1",
      at: 1700000000,
      text: "...",
      participants: [{ name: "Anonymous Voice" }],
    };
    const extract = fakeExtractor({
      "voice-1": [
        { name: "Mystery Person", confidence: 0.5 }, // no email, no companyDomain
      ],
    });
    const r = await mergeSourceItems(db, [item], extract);
    expect(r.personsCreated).toBe(0);
    expect(db.listCompanies()).toEqual([]);
  });

  test("watermark advances to the latest item.at after a successful merge", async () => {
    const items: SourceItem[] = [
      {
        sourceKind: "email",
        sourceRef: "ol-1",
        at: 1700000000,
        text: "",
        participants: [],
      },
      {
        sourceKind: "email",
        sourceRef: "ol-2",
        at: 1700000500,
        text: "",
        participants: [],
      },
    ];
    const extract = fakeExtractor({
      "ol-1": [
        {
          name: "Maya",
          email: "maya@finaldose.com",
          companyDomain: "finaldose.com",
        },
      ],
      "ol-2": [
        {
          name: "Maya",
          email: "maya@finaldose.com",
          companyDomain: "finaldose.com",
        },
      ],
    });
    await mergeSourceItems(db, items, extract);
    expect(db.getWatermark("email")).toBe(1700000500);
  });
});
