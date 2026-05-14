import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SCHEDULER_SRC = readFileSync(
  join(process.cwd(), "src/lib/flows/scheduler.ts"),
  "utf8",
);
const BASE_SRC = readFileSync(
  join(process.cwd(), "src/lib/flows/_base.ts"),
  "utf8",
);

describe("BUG_AUDIT #028: scheduler fails closed on start-marker persist failure", () => {
  test("releaseStartMarkerFailure helper exists and clears inFlight + pendingFlows", () => {
    expect(SCHEDULER_SRC).toMatch(/function\s+releaseStartMarkerFailure/);
    // Helper must clear both maps to release the slot fully.
    expect(SCHEDULER_SRC).toMatch(
      /releaseStartMarkerFailure[\s\S]*?inFlight\.delete\(name\)[\s\S]*?pendingFlows\.delete\(name\)/,
    );
  });

  test("setEntry catch in runOne calls releaseStartMarkerFailure and returns", () => {
    // Find the catch block right after the start-marker setEntry call.
    const stamp = "lastStartedBootUuid: BOOT_UUID";
    const idx = SCHEDULER_SRC.indexOf(stamp);
    expect(idx).toBeGreaterThan(-1);
    const after = SCHEDULER_SRC.slice(idx);
    const catchIdx = after.indexOf("catch (err)");
    expect(catchIdx).toBeGreaterThan(-1);
    // Walk the brace count to find the catch block body.
    const blockStart = after.indexOf("{", catchIdx);
    let depth = 1;
    let i = blockStart + 1;
    for (; i < after.length && depth > 0; i++) {
      if (after[i] === "{") depth += 1;
      else if (after[i] === "}") depth -= 1;
    }
    const block = after.slice(blockStart, i);
    expect(block).toMatch(/releaseStartMarkerFailure\(name\)/);
    expect(block).toMatch(/return/);
  });
});

describe("BUG_AUDIT #114: scheduler isDue surfaces invalid cron once per pair", () => {
  test("warnedBadCron set is declared and used in isDue", () => {
    expect(SCHEDULER_SRC).toMatch(/warnedBadCron\s*=\s*new Set<string>/);
    // Both parse and next-run failures emit deduped warnings.
    expect(SCHEDULER_SRC).toMatch(/key\s*=\s*`parse:/);
    expect(SCHEDULER_SRC).toMatch(/key\s*=\s*`next:/);
  });

  test("__resetCronWarningsForTests is exported", () => {
    expect(SCHEDULER_SRC).toMatch(/export function __resetCronWarningsForTests/);
  });
});

describe("BUG_AUDIT #141: flowSlug includes seconds + random suffix", () => {
  test("flowSlug uses 14-char timestamp (YYYYMMDDHHMMSS) plus a random hex suffix", async () => {
    const { flowSlug } = await import("../_base");
    const a = flowSlug("ship-claude");
    const b = flowSlug("ship-claude");
    // Format: <prefix>-<14 digits>-<6 hex>
    expect(a).toMatch(/^ship-claude-\d{14}-[0-9a-f]{6}$/);
    expect(b).toMatch(/^ship-claude-\d{14}-[0-9a-f]{6}$/);
    // Two consecutive calls within the same second must NOT collide
    // (random suffix differentiates).
    expect(a).not.toBe(b);
  });

  test("source still references seconds + random in the implementation", () => {
    expect(BASE_SRC).toMatch(/slice\(0,\s*14\)/);
    expect(BASE_SRC).toMatch(/Math\.random/);
  });
});
