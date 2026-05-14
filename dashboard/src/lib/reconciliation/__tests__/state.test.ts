import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readState, writeState } from "../state";

let tmpDir: string;

function stateFile(): string {
  return join(tmpDir, "state.json");
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "reconciliation-state-test-"));
});

describe("readState", () => {
  test("returns defaults when file is missing", async () => {
    const state = await readState(join(tmpDir, "nonexistent.json"));
    expect(state.enabled).toBe(true);
    expect(state.lastCycleAt).toBe(null);
    expect(state.cyclesToday).toBe(0);
    expect(state.autoCorrectsToday).toBe(0);
    expect(state.hyperQuestionsAnsweredToday).toBe(0);
    expect(typeof state.cyclesTodayResetDate).toBe("string");
    expect(state.cyclesTodayResetDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("parses existing JSON from disk", async () => {
    const stored = {
      enabled: false,
      lastCycleAt: "2026-05-01T00:00:00.000Z",
      cyclesToday: 3,
      cyclesTodayResetDate: "2026-05-01",
      autoCorrectsToday: 7,
      hyperQuestionsAnsweredToday: 2,
    };
    writeFileSync(stateFile(), JSON.stringify(stored));
    const state = await readState(stateFile());
    expect(state.enabled).toBe(false);
    expect(state.lastCycleAt).toBe("2026-05-01T00:00:00.000Z");
    expect(state.cyclesToday).toBe(3);
    expect(state.autoCorrectsToday).toBe(7);
    expect(state.hyperQuestionsAnsweredToday).toBe(2);
  });
});

describe("writeState", () => {
  test("atomic write: writes tmp then renames; no tmp file remains after success", async () => {
    const s = {
      enabled: true,
      lastCycleAt: "2026-05-04T12:00:00.000Z",
      cyclesToday: 5,
      cyclesTodayResetDate: "2026-05-04",
      autoCorrectsToday: 2,
      hyperQuestionsAnsweredToday: 1,
    };
    const file = stateFile();
    await writeState(s, file);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    const back = await readState(file);
    expect(back.cyclesToday).toBe(5);
    expect(back.lastCycleAt).toBe("2026-05-04T12:00:00.000Z");
  });

  test("written file can be re-read with correct values including lastError", async () => {
    const file = stateFile();
    const s = {
      enabled: false,
      lastCycleAt: "2026-05-04T10:00:00.000Z",
      cyclesToday: 12,
      cyclesTodayResetDate: "2026-05-04",
      autoCorrectsToday: 5,
      hyperQuestionsAnsweredToday: 3,
      lastError: "some error",
    };
    await writeState(s, file);
    const back = await readState(file);
    expect(back.enabled).toBe(false);
    expect(back.cyclesToday).toBe(12);
    expect(back.lastError).toBe("some error");
  });
});
