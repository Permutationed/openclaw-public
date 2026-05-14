import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { existsSync, writeFileSync, readFileSync, unlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquirePidLockSync,
  releasePidLockSync,
  isPidLockHeld,
} from "../pid-lock";

class FakeHeldError extends Error {
  constructor(public info: { pid: number; file: string; raw?: string }) {
    super(`fake held by pid=${info.pid} file=${info.file}`);
    this.name = "FakeHeldError";
  }
}

function uniquePath(label: string): string {
  return join(
    tmpdir(),
    `pid-lock-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    "lock.pid",
  );
}

describe("pid-lock helper", () => {
  let file: string;

  beforeEach(() => {
    file = uniquePath("t");
  });

  afterEach(() => {
    try { unlinkSync(file); } catch { /* swallow */ }
  });

  test("first acquire succeeds; foreign-pid acquire throws configured error class", () => {
    // First acquire from "us" succeeds.
    acquirePidLockSync(file);
    expect(existsSync(file)).toBe(true);
    // Now overwrite the recorded pid to simulate a different live owner.
    // PID 1 (launchd / init) is always alive on macOS + linux.
    writeFileSync(file, "1\n", "utf8");
    expect(() =>
      acquirePidLockSync(file, { errorClass: FakeHeldError }),
    ).toThrow(FakeHeldError);
    // Cleanup the foreign-owned file ourselves (release won't, not our pid).
    try { unlinkSync(file); } catch { /* swallow */ }
  });

  test("stale-PID reclaim: pre-written dead pid is unlinked and acquire succeeds", () => {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "9999999\n", "utf8");
    expect(isPidLockHeld(file).pid).toBe(9999999);
    acquirePidLockSync(file);
    // After acquire, the file should record OUR pid, not the stale one.
    const after = readFileSync(file, "utf8");
    expect(after.startsWith(String(process.pid))).toBe(true);
    releasePidLockSync(file);
    expect(existsSync(file)).toBe(false);
  });

  test("same-pid idempotent re-acquire", () => {
    acquirePidLockSync(file);
    // Second acquire from the same process must NOT throw.
    expect(() => acquirePidLockSync(file)).not.toThrow();
    releasePidLockSync(file);
  });

  test("release only-if-owned: pre-written foreign pid is NOT removed", () => {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "12345\n", "utf8");
    releasePidLockSync(file);
    expect(existsSync(file)).toBe(true);
    // Cleanup.
    try { unlinkSync(file); } catch { /* swallow */ }
  });

  test("release if owned: acquire then release removes the file", () => {
    acquirePidLockSync(file);
    expect(existsSync(file)).toBe(true);
    releasePidLockSync(file);
    expect(existsSync(file)).toBe(false);
  });

  test("isPidLockHeld returns false when file is absent", () => {
    expect(isPidLockHeld(file)).toEqual({ held: false });
  });

  test("custom errorMessage factory is invoked when no errorClass is set", () => {
    acquirePidLockSync(file);
    writeFileSync(file, "1\n", "utf8");
    expect(() =>
      acquirePidLockSync(file, {
        errorMessage: ({ pid, file: f }) => `custom-msg pid=${pid} file=${f}`,
      }),
    ).toThrow(/custom-msg pid=1 file=/);
    try { unlinkSync(file); } catch { /* swallow */ }
  });
});
