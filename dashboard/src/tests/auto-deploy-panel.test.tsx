import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { render, act } from "@testing-library/react";
import { AutoDeployPanel } from "@/components/settings/AutoDeployPanel";

// next/navigation has no client-side router in happy-dom; mock useRouter so
// the panel's `router.refresh()` call is a no-op.
mock.module("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {} }),
}));

const BASE_DATA = {
  status: {
    status: "success" as const,
    finishedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    startedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    durationMs: 12_000,
    sha: "deadbee",
    branch: "main",
    commitDate: new Date(Date.now() - 90 * 60_000).toISOString(),
    commitMessage: "test commit",
  },
  launchctl: { installed: true, paused: false, plistPresent: true },
  logTail: "[install] ok",
};

describe("AutoDeployPanel.RelativeTimestamp re-renders on the 30s tick (Stream 3 #1)", () => {
  let realSetInterval: typeof setInterval;
  let captured: Array<{ cb: () => void; ms: number }>;

  beforeEach(() => {
    realSetInterval = globalThis.setInterval;
    captured = [];
    // Capture the panel's 30_000ms interval callback so we can fire it
    // manually under act(). We still hand back a real timer (with an
    // unrelated, very long delay) so React can clear it without exploding.
    (globalThis as { setInterval: typeof setInterval }).setInterval = ((
      cb: () => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      captured.push({ cb, ms: ms ?? 0 });
      return realSetInterval(cb, 999_999, ...rest);
    }) as typeof setInterval;
  });

  afterEach(() => {
    (globalThis as { setInterval: typeof setInterval }).setInterval =
      realSetInterval;
  });

  test("the 30s interval callback drives a state update React does NOT bail out of", async () => {
    const realDateNow = Date.now;
    const fixedNow = realDateNow();
    Date.now = () => fixedNow;
    try {
      const t0 = fixedNow - 5 * 60_000;
      const data = {
        ...BASE_DATA,
        status: {
          ...BASE_DATA.status,
          finishedAt: new Date(t0).toISOString(),
        },
      };
      const { container } = render(<AutoDeployPanel data={data} />);
      const initialText = container.textContent ?? "";
      expect(initialText).toMatch(/5m ago/);

      const interval = captured.find((t) => t.ms === 30_000);
      expect(interval).toBeDefined();

      // Advance Date.now() so fmtRelative will compute a NEW label, then fire
      // the interval callback inside act(). Pre-fix the no-op toggle returned
      // the same `mounted=true` value and React.useState bailed out via
      // Object.is, so no re-render occurred and the text stayed at "5m ago"
      // until the parent re-rendered for an unrelated reason.
      Date.now = () => fixedNow + 90_000; // jump 1m30s into the future
      // Fire BOTH RelativeTimestamp intervals (commitDate + finishedAt).
      await act(async () => {
        for (const t of captured.filter((c) => c.ms === 30_000)) t.cb();
      });
      const next = container.textContent ?? "";
      // The relative label for "Last deploy" MUST have moved off "5m ago".
      expect(next.includes("5m ago")).toBe(false);
      expect(next).toMatch(/[67]m ago/);
    } finally {
      Date.now = realDateNow;
    }
  });

  test("source guard: AutoDeployPanel uses a tick counter increment, not the no-op toggle", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(
      new URL("../components/settings/AutoDeployPanel.tsx", import.meta.url),
      "utf8",
    );
    // The fix uses a `tick` counter incremented by `(t) => t + 1`. The buggy
    // pattern was `setMounted((v) => !v ? true : v)` which always returns the
    // same value once `mounted` is true.
    expect(src).toMatch(/setTick\(\(t\)\s*=>\s*t\s*\+\s*1\)/);
    // Strip line/block comments before checking the buggy pattern is gone, so
    // that documenting the prior bug in a comment doesn't trip the guard.
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
    expect(codeOnly).not.toMatch(/setMounted\(\(v\)\s*=>\s*!v\s*\?\s*true\s*:\s*v\)/);
  });
});

describe("AutoDeployPanel launchd state labels", () => {
  test("shows paused-but-resumable when the plist exists but service is unloaded", () => {
    const data = {
      ...BASE_DATA,
      launchctl: { installed: false, paused: true, plistPresent: true },
    };
    const { container, getByRole } = render(<AutoDeployPanel data={data} />);

    expect(container.textContent ?? "").toContain(
      "Paused — LaunchAgent plist is installed and ready to resume",
    );
    expect(container.textContent ?? "").toContain("paused");
    const resume = getByRole("button", { name: "Resume" }) as HTMLButtonElement;
    expect(resume.disabled).toBe(false);
  });

  test("shows missing and disables resume when the LaunchAgent plist is absent", () => {
    const data = {
      ...BASE_DATA,
      launchctl: { installed: false, paused: true, plistPresent: false },
    };
    const { container, getByRole } = render(<AutoDeployPanel data={data} />);

    expect(container.textContent ?? "").toContain(
      "Not installed — run scripts/install-auto-deploy.sh",
    );
    expect(container.textContent ?? "").toContain("missing");
    const resume = getByRole("button", { name: "Resume" }) as HTMLButtonElement;
    expect(resume.disabled).toBe(true);
  });
});
