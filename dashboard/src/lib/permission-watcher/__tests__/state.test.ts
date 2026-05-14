import { test, expect, describe } from "bun:test";
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readState,
  writeState,
  DEFAULT_ALLOWLIST,
  effectiveMode,
} from "../state";

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), "pw-state-"));
  return { dir, path: join(dir, "state.json"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("readState", () => {
  test("returns defaults when file missing", () => {
    const t = tmp();
    try {
      const s = readState(t.path);
      expect(s.mode).toBe("ask");
      expect(s.allowlist).toEqual(DEFAULT_ALLOWLIST);
      expect(s.automationAccess).toBe("unknown");
      expect(s.anomalyBrake.disabledUntil).toBeNull();
    } finally {
      t.cleanup();
    }
  });

  test("survives malformed JSON by returning defaults", () => {
    const t = tmp();
    try {
      writeFileSync(t.path, "{ broken json", "utf8");
      const s = readState(t.path);
      expect(s.mode).toBe("ask");
    } finally {
      t.cleanup();
    }
  });

  test("normalizes unknown mode to ask", () => {
    const t = tmp();
    try {
      writeFileSync(t.path, JSON.stringify({ mode: "garbage" }), "utf8");
      expect(readState(t.path).mode).toBe("ask");
    } finally {
      t.cleanup();
    }
  });
});

describe("writeState round-trip", () => {
  test("writes valid JSON readable by readState", () => {
    const t = tmp();
    try {
      writeState(
        {
          mode: "auto",
          allowlist: ["com.example.foo"],
          automationAccess: "granted",
          anomalyBrake: { disabledUntil: null, recentGrants: [1, 2] },
        },
        t.path,
      );
      expect(existsSync(t.path)).toBe(true);
      // file is JSON
      JSON.parse(readFileSync(t.path, "utf8"));
      const back = readState(t.path);
      expect(back.mode).toBe("auto");
      expect(back.allowlist).toEqual(["com.example.foo"]);
      expect(back.automationAccess).toBe("granted");
      expect(back.anomalyBrake.recentGrants).toEqual([1, 2]);
    } finally {
      t.cleanup();
    }
  });
});

describe("effectiveMode", () => {
  test("returns mode unchanged for off / ask", () => {
    expect(
      effectiveMode({
        mode: "off",
        allowlist: [],
        automationAccess: "unknown",
        anomalyBrake: { disabledUntil: null, recentGrants: [] },
      }),
    ).toBe("off");
    expect(
      effectiveMode({
        mode: "ask",
        allowlist: [],
        automationAccess: "unknown",
        anomalyBrake: { disabledUntil: null, recentGrants: [] },
      }),
    ).toBe("ask");
  });

  test("auto degrades to ask while anomaly brake is active", () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    expect(
      effectiveMode({
        mode: "auto",
        allowlist: [],
        automationAccess: "granted",
        anomalyBrake: { disabledUntil: future, recentGrants: [] },
      }),
    ).toBe("ask");
  });

  test("auto stays auto once brake expires", () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    expect(
      effectiveMode({
        mode: "auto",
        allowlist: [],
        automationAccess: "granted",
        anomalyBrake: { disabledUntil: past, recentGrants: [] },
      }),
    ).toBe("auto");
  });
});
