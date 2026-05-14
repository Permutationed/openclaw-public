import { describe, test, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsPeopleDb } from "../db";
import Database from "better-sqlite3";

/**
 * BUG_AUDIT #074: opening the DB twice must NOT re-run the migration.
 * Previously PRAGMA table_info omitted generated columns, so source_ref_key
 * was never found → migration re-ran every open.
 */
describe("leads-people DB migration runs once (BUG_AUDIT #074)", () => {
  let dir: string;

  test("opening the DB twice runs the migration exactly once", () => {
    dir = mkdtempSync(join(tmpdir(), "leads-people-test-"));
    const file = join(dir, `test-${Date.now()}.db`);

    // First open — should run migration and set user_version.
    const db1 = openLeadsPeopleDb(file);
    db1.close();

    // Inspect user_version directly.
    const raw1 = new Database(file);
    const version1 = (raw1.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    raw1.close();
    expect(version1).toBeGreaterThan(0);

    // Track migrations by intercepting person_event table changes.
    // If the migration re-ran, it would DROP and recreate person_event.
    // Insert a sentinel row to verify the table survives.
    const raw2 = new Database(file);
    // Insert a company first (required FK).
    raw2.exec(`
      INSERT OR IGNORE INTO company (id, name, domain) VALUES ('cid1', 'Test', 'test.example.com');
      INSERT OR IGNORE INTO person (id, company_id, name) VALUES ('pid1', 'cid1', 'Alice');
      INSERT INTO person_event (person_id, company_id, kind, summary, source_kind, at)
        VALUES ('pid1', 'cid1', 'email', 'test event', 'email', ${Date.now()});
    `);
    raw2.close();

    // Second open — must not drop/recreate person_event.
    const db2 = openLeadsPeopleDb(file);
    db2.close();

    // Verify sentinel row still exists.
    const raw3 = new Database(file);
    const rows = raw3.prepare("SELECT COUNT(*) AS cnt FROM person_event").get() as { cnt: number };
    raw3.close();
    expect(rows.cnt).toBe(1);

    rmSync(dir, { recursive: true, force: true });
  });
});
