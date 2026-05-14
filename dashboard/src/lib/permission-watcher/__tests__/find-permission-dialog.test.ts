import { test, expect, describe } from "bun:test";
import { findPermissionDialog } from "../index";

describe("BUG_AUDIT #022: findPermissionDialog matches by AXTitle regex", () => {
  const dialogs = [
    { title: "Safari — My Web Page", processName: "Safari" },
    {
      title: '"Codex" would like to access System Events.',
      processName: "tccd",
    },
    {
      title: '"Claude" wants to control System Preferences.',
      processName: "tccd",
    },
  ];

  test("returns the first dialog whose title matches the regex", () => {
    const result = findPermissionDialog(dialogs, /would like to access/i);
    expect(result).not.toBeNull();
    expect(result!.title).toContain("Codex");
    expect(result!.processName).toBe("tccd");
  });

  test("returns null when no title matches the regex", () => {
    const result = findPermissionDialog(dialogs, /Finder would like/i);
    expect(result).toBeNull();
  });

  test("does NOT return a non-matching entry even if it is index 0", () => {
    // Safari is index 0 but does not match the permission pattern
    const result = findPermissionDialog(dialogs, /wants to control/i);
    expect(result).not.toBeNull();
    expect(result!.title).toContain("Claude");
  });

  test("returns null on empty list", () => {
    expect(findPermissionDialog([], /allow/i)).toBeNull();
  });

  test("matches via a more specific regex (bundleId-derived title fragment)", () => {
    const result = findPermissionDialog(dialogs, /Codex.*System Events/i);
    expect(result).not.toBeNull();
    expect(result!.processName).toBe("tccd");
  });
});
