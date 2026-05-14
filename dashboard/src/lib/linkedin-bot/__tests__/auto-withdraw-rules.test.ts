import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RULES,
  readRules,
  validateRules,
  writeRules,
  evaluateRule,
} from "@/lib/linkedin-bot/auto-withdraw-rules";

const VALID_INPUT = {
  enabled: true,
  pendingDaysThreshold: 21,
  requireNoProfileActivityDays: 14,
  requireNoProfileViewedYou: false,
  sweepFrequencyHours: 6,
  updatedAt: "ignored-by-validate",
};

describe("validateRules", () => {
  test("accepts the documented MVP defaults", () => {
    const r = validateRules(VALID_INPUT);
    expect(r.ok).toBe(true);
    expect(r.rules?.enabled).toBe(true);
    expect(r.rules?.pendingDaysThreshold).toBe(21);
    expect(r.rules?.sweepFrequencyHours).toBe(6);
  });

  test("rejects non-object input", () => {
    expect(validateRules(null).ok).toBe(false);
    expect(validateRules("rules").ok).toBe(false);
    expect(validateRules(7).ok).toBe(false);
  });

  test("rejects out-of-range thresholds and exotic frequencies", () => {
    const r = validateRules({
      ...VALID_INPUT,
      pendingDaysThreshold: 0,
      requireNoProfileActivityDays: 999,
      sweepFrequencyHours: 7,
    });
    expect(r.ok).toBe(false);
    const fields = r.errors.map((e) => e.field);
    expect(fields).toContain("pendingDaysThreshold");
    expect(fields).toContain("requireNoProfileActivityDays");
    expect(fields).toContain("sweepFrequencyHours");
  });

  test("rejects when enabled / requireNoProfileViewedYou are not booleans", () => {
    const r = validateRules({
      ...VALID_INPUT,
      enabled: "yes",
      requireNoProfileViewedYou: 1,
    });
    expect(r.ok).toBe(false);
    const fields = r.errors.map((e) => e.field);
    expect(fields).toContain("enabled");
    expect(fields).toContain("requireNoProfileViewedYou");
  });

  test("stamps a fresh updatedAt and discards the supplied value", () => {
    const before = Date.now();
    const r = validateRules(VALID_INPUT);
    expect(r.rules?.updatedAt).not.toBe("ignored-by-validate");
    expect(Date.parse(r.rules!.updatedAt)).toBeGreaterThanOrEqual(before - 1000);
  });
});

describe("readRules / writeRules — round-trip with HOME override", () => {
  let tmpRoot: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    prevHome = process.env.HOME;
    tmpRoot = mkdtempSync(join(tmpdir(), "auto-withdraw-rules-"));
    process.env.HOME = tmpRoot;
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("readRules returns DEFAULT_RULES when no file exists", async () => {
    const r = await readRules();
    expect(r).toEqual(DEFAULT_RULES);
  });

  test("writeRules persists a validated copy and readRules reads it back", async () => {
    const written = await writeRules({
      enabled: true,
      pendingDaysThreshold: 30,
      requireNoProfileActivityDays: 21,
      requireNoProfileViewedYou: true,
      sweepFrequencyHours: 12,
    });
    expect(written.enabled).toBe(true);
    expect(written.pendingDaysThreshold).toBe(30);

    const read = await readRules();
    expect(read.enabled).toBe(true);
    expect(read.pendingDaysThreshold).toBe(30);
    expect(read.requireNoProfileActivityDays).toBe(21);
    expect(read.requireNoProfileViewedYou).toBe(true);
    expect(read.sweepFrequencyHours).toBe(12);
    expect(read.updatedAt).toBe(written.updatedAt);
  });

  test("writeRules throws on invalid input", async () => {
    await expect(
      writeRules({ enabled: false, sweepFrequencyHours: 5 } as unknown),
    ).rejects.toThrow(/invalid auto-withdraw rules/);
  });
});

describe("evaluateRule — fail-closed when safety field missing (BUG_AUDIT #030)", () => {
  test("rule referencing lastActivityAt returns 'deny' when row lacks the field", () => {
    expect(evaluateRule({ kind: "requireNoProfileActivityDays", value: 30 }, { id: "x" } as any)).toBe("deny");
  });
  test("rule referencing viewedYouAt returns 'deny' when row lacks the field", () => {
    expect(evaluateRule({ kind: "requireNoProfileViewedYou" }, { id: "x" } as any)).toBe("deny");
  });
  test("rule referencing lastActivityAt returns 'allow' when field is present and old enough", () => {
    const row = { lastActivityAt: new Date(Date.now() - 60 * 86400000).toISOString() };
    expect(evaluateRule({ kind: "requireNoProfileActivityDays", value: 30 }, row as any)).toBe("allow");
  });
  test("rule referencing lastActivityAt returns 'deny' when field is present and too recent", () => {
    const row = { lastActivityAt: new Date(Date.now() - 5 * 86400000).toISOString() };
    expect(evaluateRule({ kind: "requireNoProfileActivityDays", value: 30 }, row as any)).toBe("deny");
  });
  test("rule referencing viewedYouAt returns 'deny' when viewedYouAt is set", () => {
    const row = { viewedYouAt: new Date().toISOString() };
    expect(evaluateRule({ kind: "requireNoProfileViewedYou" }, row as any)).toBe("deny");
  });
  test("rule referencing viewedYouAt returns 'allow' when viewedYouAt is absent and rule is false-valued", () => {
    expect(evaluateRule({ kind: "requireNoProfileViewedYou", enabled: false }, { id: "x" } as any)).toBe("allow");
  });
});
