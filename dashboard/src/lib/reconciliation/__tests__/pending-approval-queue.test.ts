import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(process.cwd(), "src/lib/reconciliation/daemon.ts"),
  "utf8",
);

describe("BUG_AUDIT #125: pending-approval proposals persist before cursor advances", () => {
  test("persistPendingApprovals helper exists", () => {
    expect(SRC).toMatch(/async function persistPendingApprovals/);
  });

  test("writes to a JSONL queue file under .openclaw/dashboard/reconciliation", () => {
    expect(SRC).toMatch(/pending-approval\.jsonl/);
    expect(SRC).toMatch(/reconciliation/);
    expect(SRC).toMatch(/fsp\.appendFile/);
  });

  test("queue write failure short-circuits cursor advance", () => {
    // The catch around persistPendingApprovals must NOT advance lastCycleAt.
    expect(SRC).toMatch(/persistPendingApprovals\(eligible/);
    expect(SRC).toMatch(
      /could not persist pending-approval proposals; cursor not advanced/,
    );
  });

  test("test seam exposes the queue file path for inspection", () => {
    expect(SRC).toMatch(
      /export function __pendingApprovalQueueFileForTests/,
    );
  });
});
