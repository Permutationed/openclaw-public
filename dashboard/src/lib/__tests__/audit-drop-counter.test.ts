import { describe, expect, test, beforeEach } from "bun:test";

/**
 * BUG_AUDIT #043: appendEvent must increment dropCount and set lastDropAt
 * when the audit DB is unavailable or throws. getAuditDropStats() must
 * expose these counters so /api/health can surface degradation.
 */
describe("audit drop counter (BUG_AUDIT #043)", () => {
  // Each test resets module state by re-importing fresh copies.
  // We test the server/audit module (not lib/audit-log).

  test("getAuditDropStats is exported from server/audit", async () => {
    const audit = await import("@/server/audit");
    expect(typeof audit.getAuditDropStats).toBe("function");
    const stats = audit.getAuditDropStats();
    expect(typeof stats.dropCount).toBe("number");
    expect(typeof stats.lastDropAt).toBe("number");
  });

  test("dropCount increments when appendEvent cannot write (null DB)", async () => {
    const audit = await import("@/server/audit");
    // Reset stats via the reset hook (if available) or read initial state.
    const before = audit.getAuditDropStats();

    // Force a drop by passing an event when the db is null.
    // appendEvent returns null when getAuditEventsDb() returns null (degraded mode).
    // In test environment, the db is typically null (better-sqlite3 not supported in Bun).
    const result = audit.appendEvent({
      ts: Date.now(),
      kind: "TEST_EVENT",
      what: "test drop counter",
      actor: "system" as const,
    });

    const after = audit.getAuditDropStats();

    if (result === null) {
      // DB was null → drop should have been recorded
      expect(after.dropCount).toBeGreaterThan(before.dropCount);
      expect(after.lastDropAt).toBeGreaterThan(0);
    } else {
      // DB is available → no drop, counts unchanged
      expect(after.dropCount).toBe(before.dropCount);
    }
  });

  test("dropCount increases monotonically on repeated drops", async () => {
    const audit = await import("@/server/audit");
    const before = audit.getAuditDropStats();

    // Call appendEvent multiple times; if DB is null, each should increment.
    const results: Array<ReturnType<typeof audit.appendEvent>> = [];
    for (let i = 0; i < 3; i++) {
      results.push(audit.appendEvent({
        ts: Date.now() + i,
        kind: "TEST_DROP_MULTI",
        what: `drop ${i}`,
        actor: "cron" as const,
      }));
    }

    const after = audit.getAuditDropStats();
    const nullCount = results.filter((r) => r === null).length;

    if (nullCount > 0) {
      // Each null result should have incremented the counter
      expect(after.dropCount).toBeGreaterThanOrEqual(before.dropCount + nullCount);
    }
    // Counter is always non-negative
    expect(after.dropCount).toBeGreaterThanOrEqual(0);
  });
});
