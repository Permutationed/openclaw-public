import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Source-level invariants for audit-log.ts. better-sqlite3 native bindings
 * aren't built for Bun's runtime in this repo, so we use static source
 * checks instead of an instance-level test.
 */
describe("audit-log.ts invariants (regression)", () => {
  const SRC = readFileSync(join(process.cwd(), "src/lib/audit-log.ts"), "utf8");

  test("search caps query length to MAX_QUERY_LENGTH (256)", () => {
    expect(SRC).toMatch(/MAX_QUERY_LENGTH\s*=\s*256/);
    expect(SRC).toMatch(/trimmedRaw\.length\s*>\s*AuditLog\.MAX_QUERY_LENGTH/);
  });

  test("recentSince exists for filtered-time queries", () => {
    expect(SRC).toMatch(/recentSince\s*\(\s*since:\s*string,\s*limit:\s*number\s*\)/);
    expect(SRC).toMatch(/WHERE ts >= \?/);
  });

  test("recentSince uses a CACHED Statement (Stream 2 #2)", () => {
    // The buggy version did `const stmt = this.db.prepare(...)` inline on
    // every call. The fix hoists to a constructor-cached field, mirroring
    // the rest of the constructor.
    expect(SRC).toMatch(/private\s+recentSinceStmt:\s*Database\.Statement/);
    expect(SRC).toMatch(/this\.recentSinceStmt\s*=\s*this\.db\.prepare/);
    // The recentSince method itself must NOT do an inline prepare anymore.
    const slice = SRC.slice(
      SRC.indexOf("recentSince(since:"),
      SRC.indexOf("record(event:"),
    );
    expect(slice).not.toMatch(/this\.db\.prepare/);
    expect(slice).toMatch(/this\.recentSinceStmt\.all/);
  });

  test("IAuditLog interface declares full surface for stub safety", () => {
    expect(SRC).toMatch(/export interface IAuditLog/);
    expect(SRC).toMatch(/recentSince\(since:\s*string,\s*limit:\s*number\):\s*SessionEvent\[\]/);
  });

  test("FTS5 backfill is gated by an event-count vs fts-count comparison (Wave-D #6)", () => {
    // The unconditional `INSERT INTO events_fts ... LEFT JOIN ...` previously
    // ran on every constructor call. On a warm DB this is wasted I/O whose
    // cost grows linearly with the audit-log size. The fix counts both tables
    // first and only backfills when they disagree.
    expect(SRC).toMatch(/SELECT COUNT\(\*\) AS n FROM events_fts/);
    expect(SRC).toMatch(/SELECT COUNT\(\*\) AS n FROM events"/);
    expect(SRC).toMatch(/if \(eventCount !== ftsCount\)/);
    // Ensure the LEFT JOIN backfill is *inside* the conditional, not at top-level.
    const ctorSlice = SRC.slice(SRC.indexOf("FTS5 mirror"), SRC.indexOf("if (this.ftsAvailable)"));
    const conditional = ctorSlice.indexOf("if (eventCount !== ftsCount)");
    const backfill = ctorSlice.indexOf("LEFT JOIN events_fts");
    expect(conditional).toBeGreaterThan(0);
    expect(backfill).toBeGreaterThan(conditional);
  });

  test("makeNoOpAudit returns IAuditLog (no Partial<AuditLog> cast)", () => {
    expect(SRC).toMatch(/function makeNoOpAudit\(reason:\s*string\):\s*IAuditLog/);
    // The bug was `stub as AuditLog` with `Partial<AuditLog>` — strip
    // line+block comments before searching so historical references don't
    // trigger the regression check.
    const stripped = SRC
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(stripped).not.toMatch(/Partial<AuditLog>/);
    expect(stripped).not.toMatch(/stub as AuditLog/);
  });
});
