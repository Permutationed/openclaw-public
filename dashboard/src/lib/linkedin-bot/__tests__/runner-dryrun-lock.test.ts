import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(process.cwd(), "src/lib/linkedin-bot/runner.ts"),
  "utf8",
);

describe("BUG_AUDIT #033: dry-run path holds the sender lock", () => {
  test("sendOne acquires the sender lock for ALL paths (no dry-run skip)", () => {
    // sendOne body should not contain a `if (dryRun) return await tryNext`
    // early-return that bypasses acquireSenderLockSync.
    expect(SRC).not.toMatch(
      /if \(dryRun\)\s*\{\s*return\s+await\s+tryNext\(slug,/,
    );
    // The lock acquisition should be the path that wraps tryNext.
    expect(SRC).toMatch(/acquireSenderLockSync\(slug\)/);
    expect(SRC).toMatch(/await tryNext\(slug,\s*defaultOneShotOpts/);
  });

  test("comment documents the BUG_AUDIT #033 reasoning", () => {
    expect(SRC).toMatch(/BUG_AUDIT #033/);
  });
});
