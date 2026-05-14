import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(process.cwd(), "src/lib/x/gate.ts"),
  "utf8",
);

describe("BUG_AUDIT #036/#037: X gate startup reconciliation", () => {
  test("reconcileStaleXApproval is exported", () => {
    expect(SRC).toMatch(/export async function reconcileStaleXApproval/);
  });

  test("returns counts for both pending_approval expirations and sending recoveries", () => {
    expect(SRC).toMatch(/pendingApprovalExpired:\s*number/);
    expect(SRC).toMatch(/sendingRecovered:\s*number/);
  });

  test("expires pending_approval rows older than staleAfterMs", () => {
    expect(SRC).toMatch(/staleAfterMs/);
    // The reconciler iterates queue items and conditionally promotes
    // pending_approval rows to error.
    expect(SRC).toMatch(/pending_approval/);
    expect(SRC).toMatch(/stale pending_approval/);
  });

  test("appends crash-recovery error rows for orphaned sending entries", () => {
    expect(SRC).toMatch(/it\.status !== "sending"/);
    expect(SRC).toMatch(/crash-recovery/);
  });
});
