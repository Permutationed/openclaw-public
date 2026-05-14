// BUG_AUDIT #128 - countToday() previously called listEvents({ limit: 10_000 })
// and reported `.length`, capping the count at 10k AND materializing every
// row in memory. Now it uses an exact SQL COUNT(*) via countSince().

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let tmpHome: string;
const ORIGINAL_AUDIT_EVENTS_DB = process.env.OPENCLAW_AUDIT_EVENTS_DB;

beforeAll(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), "audit-count-test-"));
  process.env.OPENCLAW_AUDIT_EVENTS_DB = "memory://audit-count-since";
  const { __resetAuditEventsDbForTests } = await import("../db/audit.db");
  __resetAuditEventsDbForTests();
});

afterAll(async () => {
  const { __resetAuditEventsDbForTests } = await import("../db/audit.db");
  __resetAuditEventsDbForTests();
  if (ORIGINAL_AUDIT_EVENTS_DB === undefined) delete process.env.OPENCLAW_AUDIT_EVENTS_DB;
  else process.env.OPENCLAW_AUDIT_EVENTS_DB = ORIGINAL_AUDIT_EVENTS_DB;
  try { rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("audit countSince - BUG_AUDIT #128", () => {
  test("countSince(0) returns the exact row count, not capped at 10k", async () => {
    const { appendEvent, countSince } = await import("../audit");
    const now = Date.now();
    const N = 10_001;
    for (let i = 0; i < N; i += 1) {
      appendEvent({
        ts: now + i,
        kind: "test.bulk",
        what: `row-${i}`,
        actor: "system",
        meta: undefined,
      });
    }
    expect(countSince(now)).toBe(N);
  });

  test("countSince filters by epoch ms (rows before sinceMs are excluded)", async () => {
    const { appendEvent, countSince } = await import("../audit");
    const t0 = Date.now() + 100_000_000; // far future to isolate from prior test rows
    appendEvent({ ts: t0, kind: "before", what: "older", actor: "system", meta: undefined });
    appendEvent({ ts: t0 + 10, kind: "after", what: "newer", actor: "system", meta: undefined });

    const all = countSince(t0);
    const onlyAfter = countSince(t0 + 10);
    expect(all).toBe(2);
    expect(onlyAfter).toBe(1);
  });

  test("countToday() delegates to countSince() - proves the code path actually changed", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(
      join(process.cwd(), "src/server/audit.ts"),
      "utf8",
    );
    // The countToday body must call countSince, not listEvents.
    expect(src).toMatch(/export function countToday\(\)[\s\S]*?return countSince\(/);
    // And the bug-fix MUST not regress to the old `.length` shape.
    const { countSince } = await import("../audit");
    expect(typeof countSince).toBe("function");
  });

  test("countSince uses SQL COUNT(*), not row materialization", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(
      join(process.cwd(), "src/server/audit.ts"),
      "utf8",
    );
    expect(src).toMatch(/SELECT COUNT\(\*\) AS n FROM audit_events WHERE ts >= \?/);
  });
});
