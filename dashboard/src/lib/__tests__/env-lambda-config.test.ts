import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * M19 fix: env.LAMBDA_BASE_URL / LAMBDA_API_KEY / LAMBDA_MODEL must fall
 * back to `models.providers.lambda.*` from openclaw.json when the env vars
 * are unset. Env vars and keychain still win on conflict — this only fills
 * in the gap when neither is configured. Source-level invariants below
 * (the actual fallback path is exercised at module-load time and would
 * require manipulating the real ~/.openclaw/openclaw.json to test
 * end-to-end, which we deliberately avoid).
 */
describe("M19 — env.ts honors openclaw.json lambda block", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/lib/env.ts"),
    "utf8",
  );

  test("reads models.providers.lambda from ~/.openclaw/openclaw.json", () => {
    expect(SRC).toContain("openclaw.json");
    expect(SRC).toContain("models?.providers?.lambda");
  });

  test("env wins over openclaw.json (env first in `??` chain)", () => {
    expect(SRC).toMatch(
      /LAMBDA_BASE_URL:\s*process\.env\.LAMBDA_BASE_URL\s*\?\?\s*OC_LAMBDA\.baseUrl\s*\?\?\s*""/,
    );
    expect(SRC).toMatch(
      /LAMBDA_API_KEY:\s*process\.env\.LAMBDA_API_KEY\s*\?\?\s*OC_LAMBDA\.apiKey\s*\?\?\s*""/,
    );
    expect(SRC).toMatch(
      /process\.env\.LAMBDA_MODEL\s*\?\?\s*OC_LAMBDA\.modelId\s*\?\?\s*"Qwen\/Qwen2\.5-72B-Instruct-AWQ"/,
    );
  });

  test("getLambdaApiKey() includes the openclaw.json fallback", () => {
    expect(SRC).toMatch(
      /getSecret\("LAMBDA_API_KEY",\s*"LAMBDA_API_KEY"\)\s*\?\?\s*OC_LAMBDA\.apiKey\s*\?\?\s*""/,
    );
  });

  test("`<REDACTED>` placeholder values from openclaw.json are rejected", () => {
    // The reject helper inside readOpenclawJsonLambda must filter the same
    // placeholder shape the telegram loader rejects.
    expect(SRC).toContain("<REDACTED>");
    expect(SRC).toMatch(/\^<\\s\*redacted\\s\*>\$/i);
  });
});
