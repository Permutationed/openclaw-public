import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** D#10: each peekaboo execFile must carry an explicit timeout. */
describe("D#10 codex-puppet per-call timeout", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/lib/codex-puppet.ts"),
    "utf8",
  );

  test("execFileP call in peekabooRaw has a numeric timeout option", () => {
    // Permit any whitespace / property ordering; the 30s budget is the
    // contract the bug fix establishes.
    expect(SRC).toMatch(/timeout:\s*30_000/);
  });

  test("only one peekabooRaw call site (so the timeout covers the whole subprocess surface)", () => {
    const callSites = SRC.match(/execFileP\(env\.PEEKABOO_BIN/g) ?? [];
    expect(callSites.length).toBe(1);
  });

  test("timeout is paired with maxBuffer in the same options block", () => {
    expect(SRC).toMatch(/maxBuffer:[^}]*timeout:|timeout:[^}]*maxBuffer:/);
  });
});
