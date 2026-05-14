import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(process.cwd(), "src/lib/permission-watcher/index.ts"),
  "utf8",
);

describe("BUG_AUDIT #029: re-detect dialog identity before clicking after delayed approval", () => {
  test("handleDialog calls detectOnce after askUser returns", () => {
    // Locate the askUser block then assert detectOnce is invoked AFTER it.
    const askIdx = SRC.indexOf("askUser({");
    expect(askIdx).toBeGreaterThan(-1);
    const after = SRC.slice(askIdx);
    expect(after).toMatch(/await detectOnce/);
  });

  test("dialog identity is checked across processName, bundleId, and target", () => {
    expect(SRC).toMatch(/dialogProcessName === dialog\.dialogProcessName/);
    expect(SRC).toMatch(/requestingBundleId === dialog\.requestingBundleId/);
    expect(SRC).toMatch(/permissionTarget === dialog\.permissionTarget/);
  });

  test("identity-changed bails with perm.stale-decision and reason field", () => {
    expect(SRC).toMatch(/dialog identity changed between ask and click/);
    expect(SRC).toMatch(/perm\.stale-decision/);
  });
});
