import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * M18 follow-up: even though the telegram loader now rejects the literal
 * `<REDACTED>` placeholder, the example config should NOT ship with the
 * telegram channel marked enabled — that combination is the original
 * footgun.
 */
describe("openclaw.example.json — M18 footgun fix", () => {
  // Walk up two levels from cwd (dashboard) to the seville root.
  const examplePath = join(process.cwd(), "..", "openclaw.example.json");

  test("example telegram block is disabled (`enabled: false`)", () => {
    const raw = readFileSync(examplePath, "utf8");
    const cfg = JSON.parse(raw) as {
      channels?: { telegram?: { enabled?: boolean; botToken?: string } };
    };
    expect(cfg.channels?.telegram?.enabled).toBe(false);
  });
});
