import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Source-level invariants for env.ts. Loading env.ts directly here pulls
 * in homedir/userInfo at module scope; we'd rather not pollute the test
 * env. The static checks below catch the regressions we care about.
 */
describe("env.ts hardcoded-defaults regressions", () => {
  const SRC = readFileSync(join(process.cwd(), "src/lib/env.ts"), "utf8");

  test("LAMBDA_BASE_URL defaults to empty string (no public IP)", () => {
    // The IP may appear in a comment explaining the historical default; the
    // assertion is that the active value falls back to empty string when
    // neither env nor openclaw.json supplies a value.
    // (M19: an openclaw.json fallback was added; the empty-string final
    // fallback must remain so missing config still fails loud rather than
    // silently authenticating against a stale baked-in default.)
    expect(SRC).toMatch(
      /LAMBDA_BASE_URL:\s*process\.env\.LAMBDA_BASE_URL\s*\?\?\s*OC_LAMBDA\.baseUrl\s*\?\?\s*""/,
    );
    // And that no source line outside a comment references the IP as a
    // value. Strip line-comments and check.
    const stripped = SRC.replace(/\/\/.*$/gm, "");
    expect(stripped).not.toMatch(/192\.222\.53\.63/);
  });

  test("USER_ID defaults to OS userInfo().username, not 'operator'", () => {
    expect(SRC).not.toMatch(/USER_ID:\s*process\.env\.USER_ID\s*\?\?\s*"operator"/);
    expect(SRC).toMatch(/userInfo\(\)\.username/);
  });

  test("HOME validation logs a warning for implausible homedir", () => {
    expect(SRC).toMatch(/\/var\/empty/);
    expect(SRC).toMatch(/implausible/);
  });
});
