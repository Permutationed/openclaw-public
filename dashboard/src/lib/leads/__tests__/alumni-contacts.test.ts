import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsDb } from "../db";
import {
  upsertAlumniContact,
  findAlumniByQueryName,
  listAlumniContacts,
  countAlumniContacts,
} from "../alumni-contacts";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "alumni-db-"));
  dbPath = join(dir, "leads.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("alumni_contacts persistence", () => {
  test("inserts a new contact and reads it back via query name", () => {
    const db = openLeadsDb(dbPath);
    upsertAlumniContact(db, {
      name: "Jane Cardinal",
      email: "jane@example.com",
      gradYear: 2015,
      major: "CS",
      employer: "Acme",
      sourceUrl: "https://alumnidirectory.stanford.edu/profile/jane-cardinal",
      queryName: "Jane Cardinal",
    });
    const hits = findAlumniByQueryName(db, "Jane Cardinal");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.email).toBe("jane@example.com");
    expect(hits[0]?.gradYear).toBe(2015);
    db.close();
  });

  test("preserves missing email as null but still persists the row", () => {
    const db = openLeadsDb(dbPath);
    upsertAlumniContact(db, {
      name: "John Hidden",
      email: null,
      sourceUrl: "https://alumnidirectory.stanford.edu/profile/john-hidden",
      queryName: "John Hidden",
    });
    const hits = findAlumniByQueryName(db, "John Hidden");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.email).toBeNull();
    db.close();
  });

  test("upsert is idempotent on source_url and merges new non-null fields", () => {
    const db = openLeadsDb(dbPath);
    const url = "https://alumnidirectory.stanford.edu/profile/iterative";
    upsertAlumniContact(db, {
      name: "Iterative Person",
      email: null,
      sourceUrl: url,
      queryName: "Iterative",
    });
    upsertAlumniContact(db, {
      name: "Iterative Person",
      email: "found@later.com",
      gradYear: 2020,
      sourceUrl: url,
      queryName: "Iterative Re-run",
    });
    const all = listAlumniContacts(db);
    expect(all).toHaveLength(1);
    expect(all[0]?.email).toBe("found@later.com");
    expect(all[0]?.gradYear).toBe(2020);
    expect(all[0]?.queryName).toBe("Iterative Re-run");
    db.close();
  });

  test("upsert does not clobber an existing email with a later null", () => {
    const db = openLeadsDb(dbPath);
    const url = "https://alumnidirectory.stanford.edu/profile/sticky";
    upsertAlumniContact(db, {
      name: "Sticky",
      email: "sticky@example.com",
      sourceUrl: url,
      queryName: "Sticky",
    });
    upsertAlumniContact(db, {
      name: "Sticky",
      email: null,
      sourceUrl: url,
      queryName: "Sticky 2",
    });
    expect(listAlumniContacts(db)[0]?.email).toBe("sticky@example.com");
    db.close();
  });

  test("count splits total vs with-email", () => {
    const db = openLeadsDb(dbPath);
    upsertAlumniContact(db, { name: "A", email: "a@x.com", sourceUrl: "u/a", queryName: "A" });
    upsertAlumniContact(db, { name: "B", email: null, sourceUrl: "u/b", queryName: "B" });
    upsertAlumniContact(db, { name: "C", email: "c@x.com", sourceUrl: "u/c", queryName: "C" });
    expect(countAlumniContacts(db)).toEqual({ total: 3, withEmail: 2 });
    db.close();
  });

  test("listAlumniContacts({ withEmailOnly }) filters", () => {
    const db = openLeadsDb(dbPath);
    upsertAlumniContact(db, { name: "A", email: "a@x.com", sourceUrl: "u/a", queryName: "A" });
    upsertAlumniContact(db, { name: "B", email: null, sourceUrl: "u/b", queryName: "B" });
    expect(listAlumniContacts(db, { withEmailOnly: true })).toHaveLength(1);
    expect(listAlumniContacts(db)).toHaveLength(2);
    db.close();
  });
});
