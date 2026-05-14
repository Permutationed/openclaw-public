import { test, expect, describe } from "bun:test";
import { decideAuto, type PermissionState } from "../state";
import { parseScan } from "../detector";

const fullAuto: PermissionState = {
  mode: "auto",
  allowlist: ["com.openai.Codex", "com.anthropic.claude"],
  automationAccess: "granted",
  anomalyBrake: { disabledUntil: null, recentGrants: [] },
};

describe("decideAuto", () => {
  test("auto + allowlisted bundle → allow", () => {
    expect(decideAuto(fullAuto, "com.openai.Codex").allow).toBe(true);
  });
  test("auto + non-allowlisted bundle → deny (caller falls back to ask)", () => {
    const r = decideAuto(fullAuto, "com.example.foo");
    expect(r.allow).toBe(false);
    expect(r.reason).toMatch(/allowlist/);
  });
  test("ask mode → never auto-allow", () => {
    const r = decideAuto({ ...fullAuto, mode: "ask" }, "com.openai.Codex");
    expect(r.allow).toBe(false);
    expect(r.reason).toContain("ask");
  });
  test("off mode → never auto-allow", () => {
    const r = decideAuto({ ...fullAuto, mode: "off" }, "com.openai.Codex");
    expect(r.allow).toBe(false);
  });
});

describe("parseScan", () => {
  test("recognizes a tccd 'would like to access' window", () => {
    const stdout = `tccd | "Codex" would like to access System Events.\n`;
    const dialog = parseScan(stdout, new Date(0));
    expect(dialog).not.toBeNull();
    expect(dialog!.requestingApp).toBe("Codex");
    expect(dialog!.requestingBundleId).toBe("com.openai.Codex");
    expect(dialog!.dialogProcessName).toBe("tccd");
    expect(dialog!.permissionTarget).toContain("System Events");
  });
  test("ignores ordinary windows without permission language", () => {
    const stdout = `Safari | Inbox\nFinder | Downloads\n`;
    expect(parseScan(stdout)).toBeNull();
  });
  test("falls back to unknown bundle id for unrecognized apps", () => {
    const stdout = `tccd | "MyTool" wants to access Documents.\n`;
    const d = parseScan(stdout)!;
    expect(d.requestingBundleId.startsWith("unknown.")).toBe(true);
  });
});
