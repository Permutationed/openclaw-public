import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CLAUDE_SRC = readFileSync(
  join(process.cwd(), "src/lib/flows/ship-via-claude.ts"),
  "utf8",
);
const CODEX_SRC = readFileSync(
  join(process.cwd(), "src/lib/flows/ship-via-codex-use.ts"),
  "utf8",
);
const RESEARCH_SRC = readFileSync(
  join(process.cwd(), "src/lib/flows/research-then-brief.ts"),
  "utf8",
);
const BRIEF_SRC = readFileSync(
  join(process.cwd(), "src/lib/flows/daily-brief.ts"),
  "utf8",
);
const SWEEP_SRC = readFileSync(
  join(process.cwd(), "src/lib/flows/email-lead-sweep.ts"),
  "utf8",
);

describe("BUG_AUDIT #116: ship-via-* capture HEAD before checkout, restore in finish on failure", () => {
  test("ship-via-claude captures originalHead BEFORE checkout", () => {
    // The capture must come before `git(["checkout", "-b", data.branch]`.
    const capIdx = CLAUDE_SRC.indexOf("originalHead");
    const checkoutIdx = CLAUDE_SRC.indexOf('checkout", "-b"');
    expect(capIdx).toBeGreaterThan(-1);
    expect(checkoutIdx).toBeGreaterThan(-1);
    expect(capIdx).toBeLessThan(checkoutIdx);
  });

  test("ship-via-claude finish() restores HEAD on failure (not on success)", () => {
    expect(CLAUDE_SRC).toMatch(/if \(!ok && originalHead/);
    expect(CLAUDE_SRC).toMatch(/git\(\["checkout", originalHead\]/);
  });

  test("ship-via-codex-use captures originalHead BEFORE checkout", () => {
    const capIdx = CODEX_SRC.indexOf("originalHead");
    const checkoutIdx = CODEX_SRC.indexOf('checkout", "-b"');
    expect(capIdx).toBeGreaterThan(-1);
    expect(checkoutIdx).toBeGreaterThan(-1);
    expect(capIdx).toBeLessThan(checkoutIdx);
  });

  test("ship-via-codex-use finish() restores HEAD on failure", () => {
    expect(CODEX_SRC).toMatch(/if \(!ok && originalHead/);
  });
});

describe("BUG_AUDIT #117: research-then-brief returns ok:false when LM research fails", () => {
  test("ok is computed from the LM research step", () => {
    expect(RESEARCH_SRC).toMatch(/lmResearchStep/);
    expect(RESEARCH_SRC).toMatch(/!!pageBody/);
    expect(RESEARCH_SRC).toMatch(/error\s*=\s*ok\s*\?\s*undefined/);
  });
});

describe("BUG_AUDIT #118: daily-brief surfaces notify failures", () => {
  test("notify is wrapped in timeStep and notify.ok feeds the final result.ok", () => {
    expect(BRIEF_SRC).toMatch(/notifyStep\s*=\s*await timeStep/);
    expect(BRIEF_SRC).toMatch(/ok:\s*notifyStep\.ok/);
  });
});

describe("BUG_AUDIT #119: email-lead-sweep includes pushOk in flow ok", () => {
  test("overall ok is derived from result.ok && pushOk", () => {
    expect(SWEEP_SRC).toMatch(/overallOk\s*=\s*result\.ok\s*&&\s*pushOk/);
    expect(SWEEP_SRC).toMatch(/ok:\s*overallOk/);
  });
});
