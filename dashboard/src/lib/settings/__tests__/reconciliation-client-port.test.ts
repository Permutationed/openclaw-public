import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * D#14: SSR helper must use env.PORT (18790) as the fallback when
 * process.env.PORT is unset, not the hardcoded 3000 from the legacy
 * Next.js default.
 */
describe("D#14 reconciliation-client SSR port resolution", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/lib/settings/reconciliation-client.ts"),
    "utf8",
  );

  test("resolveUrl no longer hardcodes 3000", () => {
    // Allow the comment to mention 3000 (it explains the bug). Strip
    // comments before checking.
    const codeOnly = SRC.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    // Look for `?? "3000"` patterns specifically — single string literal
    // alone could appear elsewhere.
    expect(codeOnly).not.toMatch(/process\.env\.PORT\s*\?\?\s*["']3000["']/);
  });

  test("resolveUrl defaults to the dashboard port", () => {
    expect(SRC).toMatch(/process\.env\.PORT\s*\?\?\s*["']18790["']/);
  });

  test("resolveUrl honors process.env.PORT first (override semantics)", () => {
    expect(SRC).toMatch(/process\.env\.PORT\s*\?\?/);
  });
});
