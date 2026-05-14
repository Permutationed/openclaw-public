import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * M21 fix: failures from /api/x/mentions and /api/x/replies must be
 * accompanied by an HTTP error status, not 200. Downstream/gating failures
 * → 502; internal failures → 500. Source-level invariants below.
 */
describe("M21 — x route failure paths return non-200 status", () => {
  test("/api/x/mentions: pipeline failure → 502", () => {
    const src = readFileSync(
      join(process.cwd(), "src/app/api/x/mentions/route.ts"),
      "utf8",
    );
    // The result.ok === false branch must include `{ status: 502 }`.
    expect(src).toMatch(
      /if\s*\(\s*!result\.ok\s*\)\s*\{[\s\S]*?status:\s*502/,
    );
  });

  test("/api/x/replies: gate-throw branch returns 502", () => {
    const src = readFileSync(
      join(process.cwd(), "src/app/api/x/replies/route.ts"),
      "utf8",
    );
    // The catch around enqueueAndRoute must produce a 502.
    expect(src).toMatch(
      /catch\s*\([^)]*\)\s*\{[\s\S]*?setSuggestionStatus[\s\S]*?status:\s*502/,
    );
  });
});
