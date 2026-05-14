import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("reconciliation_cycle flow registration", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/lib/flows/registry.ts"),
    "utf8",
  );

  test("registers reconciliation_cycle with 15-minute cron", () => {
    expect(SRC).toMatch(/reconciliation_cycle:\s*{/);
    expect(SRC).toMatch(/defaultCron:\s*"\*\/15 \* \* \* \*"/);
  });

  test("delegates to reconciliationCycleFlow", () => {
    expect(SRC).toMatch(/import\s*{\s*reconciliationCycleFlow\s*}\s*from\s*"@\/lib\/flows\/reconciliation-cycle"/);
    expect(SRC).toMatch(/run:\s*\(\)\s*=>\s*reconciliationCycleFlow\(\)/);
  });
});

describe("reconciliationCycleFlow result mapping", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/lib/flows/reconciliation-cycle.ts"),
    "utf8",
  );

  test("calls runCycle from the daemon module", () => {
    expect(SRC).toMatch(/import\s*{\s*runCycle\s*}\s*from\s*"@\/lib\/reconciliation\/daemon"/);
    expect(SRC).toMatch(/await runCycle\(\)/);
  });

  test("maps CycleResult into FlowResult shape", () => {
    expect(SRC).toMatch(/ok:\s*result\.ok/);
    expect(SRC).toMatch(/startedAt:\s*result\.startedAt/);
    expect(SRC).toMatch(/durationMs:\s*result\.durationMs/);
    expect(SRC).toMatch(/data:\s*result/);
  });
});
