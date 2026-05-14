/**
 * BUG_AUDIT regression tests for origami/db.ts.
 * Covers: #133 — migration preserves verified emails (does not clear them).
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openOrigamiDb, __resetOrigamiDbForTests } from "../db";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "origami-db-bug-"));
  dbPath = join(dir, "origami.sqlite");
  __resetOrigamiDbForTests();
});
afterEach(() => {
  __resetOrigamiDbForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe("BUG_AUDIT #133 — migration preserves verified emails", () => {
  test("a row with a non-null email keeps it after migration", () => {
    // Step 1: open with the canonical schema so all required columns
    // (run_id, etc.) exist.
    const initial = openOrigamiDb(dbPath);
    initial.close();
    __resetOrigamiDbForTests();

    // Step 2: seed FK parents (run + company), then insert a row with
    // email set + email_status='unknown' (the legacy state the
    // migration WHERE clause matches).
    const seed = new Database(dbPath);
    seed.pragma("foreign_keys = ON");
    seed
      .prepare(
        `INSERT INTO runs (id, prompt, target_count, shard_count, status, created_at)
         VALUES (?, 'p', 1, 1, 'done', ?)`,
      )
      .run("r1", Date.now());
    seed
      .prepare(
        `INSERT INTO companies (id, run_id, name, status, created_at) VALUES (?, ?, ?, 'verified', ?)`,
      )
      .run("c1", "r1", "Acme", Date.now());
    seed
      .prepare(
        `INSERT INTO people (id, run_id, company_id, first_name, last_name, email,
                             email_candidate, email_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 'unknown', ?)`,
      )
      .run("p1", "r1", "c1", "Alice", "X", "alice@x.com", Date.now());
    seed.close();

    // Step 3: open again so the migration UPDATE runs against the
    // legacy row.
    const db = openOrigamiDb(dbPath);
    db.close();

    const ck = new Database(dbPath);
    const row = ck
      .prepare(
        "SELECT email, email_candidate, email_status, email_reason FROM people WHERE id = ?",
      )
      .get("p1") as {
      email: string | null;
      email_candidate: string | null;
      email_status: string;
      email_reason: string | null;
    };
    ck.close();
    // Pre-fix: email = NULL (cleared) and status='legacy'.
    // Post-fix: email is preserved AND status='verified'.
    expect(row.email).toBe("alice@x.com");
    expect(row.email_candidate).toBe("alice@x.com");
    expect(row.email_status).toBe("verified");
    expect(row.email_reason).toContain("preserved verified email");
  });
});
