import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";

/** Pre-check both LAMBDA_API_KEY and LAMBDA_BASE_URL so an empty baseURL doesn't bury a downstream OpenAI throw. */
describe("draft route 503 pre-checks both LAMBDA_API_KEY and LAMBDA_BASE_URL", () => {
  const SRC = readFileSync(
    new URL("../../app/api/channels/[channel]/draft/route.ts", import.meta.url),
    "utf8",
  );

  test("source: rejects missing LAMBDA_API_KEY with 503", () => {
    expect(SRC).toMatch(/getLambdaApiKey\(\)/);
    expect(SRC).toMatch(/LLM unconfigured: set LAMBDA_API_KEY[\s\S]*?status:\s*503/);
  });

  test("source: rejects missing LAMBDA_BASE_URL with 503 BEFORE constructing OpenAI", () => {
    // The base-URL guard MUST be present and MUST land before the actual
    // `new OpenAI({` invocation. Strip comments first so we don't match the
    // `new OpenAI({...})` mention in the docblock above the guard.
    expect(SRC).toMatch(/!env\.LAMBDA_BASE_URL/);
    expect(SRC).toMatch(/LLM unconfigured: set LAMBDA_BASE_URL[\s\S]*?status:\s*503/);
    const codeOnly = SRC
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
    const baseUrlGuardIdx = codeOnly.indexOf("!env.LAMBDA_BASE_URL");
    const newOpenAiIdx = codeOnly.indexOf("new OpenAI(");
    expect(baseUrlGuardIdx).toBeGreaterThan(0);
    expect(newOpenAiIdx).toBeGreaterThan(0);
    expect(baseUrlGuardIdx).toBeLessThan(newOpenAiIdx);
  });
});
