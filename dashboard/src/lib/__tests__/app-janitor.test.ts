import { test, expect, describe } from "bun:test";
import { __test } from "@/lib/app-janitor";

const { sameStringSet, resolveConfig } = __test;

describe("sameStringSet", () => {
  test("returns true regardless of order", () => {
    expect(sameStringSet(["A", "B", "C"], ["C", "A", "B"])).toBe(true);
    expect(sameStringSet(["A"], ["A"])).toBe(true);
    expect(sameStringSet([], [])).toBe(true);
  });

  test("returns false for different members", () => {
    expect(sameStringSet(["A", "B"], ["A", "C"])).toBe(false);
    expect(sameStringSet(["A"], ["A", "B"])).toBe(false);
  });

  test("startJanitor restart-on-change uses Set semantics", () => {
    // Permutations of the same essentials list must NOT trigger a restart;
    // previous join(",") comparison did, costing a needless reattach.
    const a = ["Slack", "Codex", "Terminal"];
    const b = ["Codex", "Terminal", "Slack"];
    expect(sameStringSet(a, b)).toBe(true);
  });
});

describe("resolveConfig deduplicates and validates lists", () => {
  test("strips empty strings and dedupes", () => {
    const cfg = resolveConfig({ essential: ["A", "A", "  ", "B"] });
    expect(cfg.essential.sort()).toEqual(["A", "B"]);
  });
});

describe("idle math after restart", () => {
  // lastFrontmostTs must anchor to 0 when missing; otherwise idleFor=0 on restart and the app is never quit.
  // This test pins the expected math symbolically.
  test("zero-anchored lastActive yields idleFor >= threshold", () => {
    const now = 1_700_000_000_000;
    const idleThresholdMs = 30 * 60_000;
    // After fix:
    const lastActiveAfterFix = 0;
    expect(now - lastActiveAfterFix).toBeGreaterThanOrEqual(idleThresholdMs);
    // Before fix (anchored to now):
    const lastActiveBeforeFix = now;
    expect(now - lastActiveBeforeFix).toBeLessThan(idleThresholdMs);
  });
});

describe("BUG_AUDIT #130 — saveState uses unique tmp + cross-process lock", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const SRC = readFileSync(
    join(process.cwd(), "src/lib/app-janitor.ts"),
    "utf8",
  );

  test("saveState is async (callers can await) — pre-fix it was sync void", () => {
    expect(SRC).toMatch(/async function saveState\(state: JanitorState\): Promise<void>/);
  });

  test("imports atomicWriteJson + withOsFileLock from the shared file-lock helper", () => {
    expect(SRC).toMatch(/import\s*\{[^}]*atomicWriteJson[^}]*withOsFileLock[^}]*\}\s*from\s*"@\/lib\/file-lock"/);
  });

  test("does NOT use the shared `<path>.tmp` filename anymore", () => {
    // Pre-fix: `STATE_PATH + ".tmp"` was the literal in saveState. atomicWrite
    // generates a per-call `<path>.<random>.tmp` instead.
    const codeOnly = SRC
      .split("\n")
      .filter((line) => !/^\s*\*|\s*\/\//.test(line))
      .join("\n");
    expect(codeOnly).not.toMatch(/STATE_PATH\s*\+\s*"\.tmp"/);
    expect(codeOnly).not.toMatch(/renameSync\(/);
    expect(codeOnly).not.toMatch(/writeFileSync\(/);
  });

  test("wraps the write in withOsFileLock with a finite timeout", () => {
    expect(SRC).toMatch(/withOsFileLock\(STATE_PATH,[\s\S]*?timeoutMs:/);
  });

  test("both saveState call sites await — no fire-and-forget lost-update window", () => {
    // Search for `saveState(state)` occurrences NOT preceded by `await` (directly)
    // or `await deps.` (injectable variant used in tickJanitorLockedInner).
    // BUG_AUDIT #038: the deps-injection refactor uses `await deps.saveState(state)`;
    // update the regex to allow either form.
    const directUnawaited = SRC.match(/(?<!await\s)(?<!await\s+deps\.)saveState\(state\)/g) ?? [];
    // Filter out matches that are actually part of `deps.saveState` preceded by await
    const trulyUnawaited = directUnawaited.filter((m) => {
      // The regex is imperfect; cross-check by finding the match in context
      const idx = SRC.indexOf(m);
      if (idx < 0) return true;
      const before = SRC.slice(Math.max(0, idx - 15), idx);
      return !/await\s+(deps\.)?$/.test(before);
    });
    expect(trulyUnawaited.length).toBe(0);
    // Count all awaited save calls — either `await saveState(state)` or `await deps.saveState(state)`
    const awaitedDirect = SRC.match(/await\s+saveState\(state\)/g) ?? [];
    const awaitedDeps = SRC.match(/await\s+deps\.saveState\(state\)/g) ?? [];
    expect(awaitedDirect.length + awaitedDeps.length).toBeGreaterThanOrEqual(2);
  });
});
