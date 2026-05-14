import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSettings, writeSettings } from "../settings";

let tmpDir: string;

function settingsFile(): string {
  return join(tmpDir, "reconciliation.json");
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "reconciliation-settings-test-"));
});

describe("readSettings", () => {
  test("returns defaults when file is missing", async () => {
    const s = await readSettings(join(tmpDir, "nonexistent.json"));
    expect(s.cycleIntervalMinutes).toBe(15);
    expect(s.maxAutoCorrectsPerCycle).toBe(10);
    expect(s.maxAutoCorrectsPerDay).toBe(80);
    expect(s.autoCorrectConfidenceThreshold).toBe(0.85);
    expect(s.emailDigestMinConfidence).toBe(0.5);
    // C#18 default: human approval is REQUIRED out of the box.
    expect(s.requireHumanApprovalForExternal).toBe(true);
  });

  test("merges file values over defaults", async () => {
    writeFileSync(settingsFile(), JSON.stringify({ cycleIntervalMinutes: 5 }));
    const s = await readSettings(settingsFile());
    expect(s.cycleIntervalMinutes).toBe(5);
    expect(s.maxAutoCorrectsPerCycle).toBe(10);
  });

  test("C#20: non-number numeric fields fall back to per-field defaults", async () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({
        // string instead of number
        maxAutoCorrectsPerDay: "not-a-number",
        // explicit NaN literal serializes to null but try a poisoned float-as-string path
        maxAutoCorrectsPerCycle: null,
        autoCorrectConfidenceThreshold: false,
      }),
    );
    const s = await readSettings(settingsFile());
    expect(s.maxAutoCorrectsPerDay).toBe(80);
    expect(s.maxAutoCorrectsPerCycle).toBe(10);
    expect(s.autoCorrectConfidenceThreshold).toBe(0.85);
  });

  test("C#20: non-boolean approval flag falls back to default true", async () => {
    writeFileSync(
      settingsFile(),
      JSON.stringify({ requireHumanApprovalForExternal: "no" }),
    );
    const s = await readSettings(settingsFile());
    expect(s.requireHumanApprovalForExternal).toBe(true);
  });

  test("C#20: malformed JSON returns full defaults (does not throw)", async () => {
    writeFileSync(settingsFile(), "{not json");
    const s = await readSettings(settingsFile());
    expect(s.maxAutoCorrectsPerCycle).toBe(10);
    expect(s.cycleIntervalMinutes).toBe(15);
  });

  test("C#20: a non-object root (e.g. array) returns full defaults", async () => {
    writeFileSync(settingsFile(), JSON.stringify([1, 2, 3]));
    const s = await readSettings(settingsFile());
    expect(s.maxAutoCorrectsPerDay).toBe(80);
  });
});

describe("writeSettings", () => {
  test("partial update merges with existing settings", async () => {
    const file = settingsFile();
    await writeSettings({ maxAutoCorrectsPerCycle: 20 }, file);
    const s = await readSettings(file);
    expect(s.maxAutoCorrectsPerCycle).toBe(20);
    expect(s.cycleIntervalMinutes).toBe(15);
  });

  test("atomic write leaves no tmp file after success", async () => {
    const file = settingsFile();
    await writeSettings({ autoCorrectConfidenceThreshold: 0.9 }, file);
    expect(existsSync(file)).toBe(true);
    const { readdirSync } = await import("node:fs");
    const dir = (await import("node:path")).dirname(file);
    const base = (await import("node:path")).basename(file);
    const leftover = readdirSync(dir).filter((f) => f.startsWith(base) && f.endsWith(".tmp"));
    expect(leftover.length).toBe(0);
  });

  test("multiple writes accumulate correctly", async () => {
    const file = settingsFile();
    await writeSettings({ cycleIntervalMinutes: 30 }, file);
    await writeSettings({ maxAutoCorrectsPerCycle: 5 }, file);
    const s = await readSettings(file);
    expect(s.cycleIntervalMinutes).toBe(30);
    expect(s.maxAutoCorrectsPerCycle).toBe(5);
    expect(s.autoCorrectConfidenceThreshold).toBe(0.85);
  });
});
