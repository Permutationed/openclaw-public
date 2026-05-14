import { test, expect, describe } from "bun:test";
import { autoAllowDialog, type AutoAllowDeps } from "../index";
import type { DetectedDialog } from "../detector";

function makeDialog(overrides: Partial<DetectedDialog> = {}): DetectedDialog {
  return {
    requestingApp: "Codex",
    requestingBundleId: "com.openai.Codex",
    permissionTarget: "System Events",
    dialogProcessName: "tccd",
    rawTitle: '"Codex" would like to access System Events.',
    detectedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("BUG_AUDIT #021: autoAllowDialog re-detects before clicking", () => {
  test("calls click when re-detect returns same dialog identity", async () => {
    const original = makeDialog();
    let clickCalled = false;

    const deps: AutoAllowDeps = {
      detect: async () => makeDialog(), // same identity
      click: async () => {
        clickCalled = true;
        return { ok: true, detail: "ok" };
      },
    };

    await autoAllowDialog(original, deps);
    expect(clickCalled).toBe(true);
  });

  test("does NOT click when re-detect returns null (dialog vanished)", async () => {
    const original = makeDialog();
    let clickCalled = false;

    const deps: AutoAllowDeps = {
      detect: async () => null, // dialog disappeared
      click: async () => {
        clickCalled = true;
        return { ok: true, detail: "ok" };
      },
    };

    await autoAllowDialog(original, deps);
    expect(clickCalled).toBe(false);
  });

  test("does NOT click when re-detect returns a different process name", async () => {
    const original = makeDialog();
    let clickCalled = false;

    const deps: AutoAllowDeps = {
      detect: async () => makeDialog({ dialogProcessName: "UserNotificationCenter" }),
      click: async () => {
        clickCalled = true;
        return { ok: true, detail: "ok" };
      },
    };

    await autoAllowDialog(original, deps);
    expect(clickCalled).toBe(false);
  });

  test("does NOT click when re-detect returns a different bundleId", async () => {
    const original = makeDialog();
    let clickCalled = false;

    const deps: AutoAllowDeps = {
      detect: async () => makeDialog({ requestingBundleId: "com.anthropic.claude" }),
      click: async () => {
        clickCalled = true;
        return { ok: true, detail: "ok" };
      },
    };

    await autoAllowDialog(original, deps);
    expect(clickCalled).toBe(false);
  });

  test("does NOT click when re-detect returns a different permissionTarget", async () => {
    const original = makeDialog();
    let clickCalled = false;

    const deps: AutoAllowDeps = {
      detect: async () => makeDialog({ permissionTarget: "Contacts" }),
      click: async () => {
        clickCalled = true;
        return { ok: true, detail: "ok" };
      },
    };

    await autoAllowDialog(original, deps);
    expect(clickCalled).toBe(false);
  });
});
