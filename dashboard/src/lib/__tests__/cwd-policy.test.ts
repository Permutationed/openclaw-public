import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, existsSync, rmSync } from "node:fs";
import {
  ALLOWED_CWD_DESCRIPTION,
  allowedCwdPrefixes,
  assertAllowedCwd,
  isAllowedCwd,
} from "@/lib/cwd-policy";

const HOME = homedir();

// BUG_AUDIT #002: isAllowedCwd now rejects nonexistent paths (TOCTOU
// fix). These tests need real on-disk paths under the allowed roots; we
// create them once and clean them up after.
const TEST_PATHS = [
  join(HOME, "code", "openclaw-cwd-test"),
  join(HOME, "conductor", "workspaces", "openclaw-cwd-test"),
  join(HOME, "Documents", "openclaw-cwd-test"),
  join(HOME, ".openclaw", "openclaw-cwd-test"),
];
const SUB_PATHS = TEST_PATHS.map((p) => join(p, "somesub", "dir"));

beforeAll(() => {
  for (const p of [...TEST_PATHS, ...SUB_PATHS]) {
    try {
      mkdirSync(p, { recursive: true });
    } catch {
      /* best-effort — some allowed roots may not be creatable in CI */
    }
  }
});
afterAll(() => {
  for (const p of TEST_PATHS) {
    try {
      if (existsSync(p)) rmSync(p, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe("cwd-policy (H2)", () => {
  test("empty / undefined / null inputs are allowed (caller uses default cwd)", () => {
    expect(isAllowedCwd("")).toBe(true);
    expect(isAllowedCwd(undefined)).toBe(true);
    expect(isAllowedCwd(null)).toBe(true);
    // assertAllowedCwd is a no-op for empty input.
    expect(() => assertAllowedCwd("")).not.toThrow();
    expect(() => assertAllowedCwd(undefined)).not.toThrow();
  });

  test("each documented allow-list root that exists on disk is accepted", () => {
    for (const root of allowedCwdPrefixes()) {
      // BUG_AUDIT #002: only roots that actually exist will pass post-fix.
      // CI may not have all of them — skip the existence-gated check there.
      //
      // BUG_AUDIT #034: isAllowedCwd now fails closed when realpathSync throws.
      // On macOS, ~/Documents may throw EPERM due to Privacy restrictions — skip
      // those roots so the test doesn't assert false expectations about roots
      // that the OS doesn't permit realpath to resolve.
      if (!existsSync(root)) continue;
      // Check if realpathSync succeeds on this root before asserting.
      try {
        const { realpathSync } = require("node:fs");
        realpathSync(root); // will throw EPERM on macOS for Privacy-restricted dirs
      } catch {
        // realpathSync fails for this root → isAllowedCwd returns false (expected post-fix).
        continue;
      }
      expect(isAllowedCwd(root)).toBe(true);
    }
  });

  test("real paths under ~/code, ~/conductor, ~/Documents, ~/.openclaw are allowed", () => {
    // We created these in beforeAll, so they exist on disk.
    for (const p of TEST_PATHS) {
      if (existsSync(p)) {
        expect(isAllowedCwd(p)).toBe(true);
      }
    }
    // Sub-paths also pass when on-disk.
    for (const p of SUB_PATHS) {
      if (existsSync(p)) {
        expect(isAllowedCwd(p)).toBe(true);
      }
    }
  });

  test("paths outside the allow-list are rejected", () => {
    expect(isAllowedCwd("/tmp")).toBe(false);
    expect(isAllowedCwd("/etc")).toBe(false);
    expect(isAllowedCwd("/")).toBe(false);
    expect(isAllowedCwd(join(HOME, "Downloads"))).toBe(false);
    expect(isAllowedCwd(join(HOME, "Library"))).toBe(false);
    // A "code-adjacent" sibling that happens to share a prefix string but is
    // not under the allow-list root must NOT match (sep boundary check).
    expect(isAllowedCwd(`${join(HOME, "code")}-evil`)).toBe(false);
  });

  test("assertAllowedCwd throws on disallowed path with helpful message", () => {
    expect(() => assertAllowedCwd("/tmp/anything")).toThrow(
      ALLOWED_CWD_DESCRIPTION,
    );
  });

  test("allow-list description names every prefix root by tilde shorthand", () => {
    expect(ALLOWED_CWD_DESCRIPTION).toContain("~/code");
    expect(ALLOWED_CWD_DESCRIPTION).toContain("~/conductor");
    expect(ALLOWED_CWD_DESCRIPTION).toContain("~/Documents");
    expect(ALLOWED_CWD_DESCRIPTION).toContain("~/.openclaw");
  });

  // BUG_AUDIT #002 — TOCTOU regression guard. A nonexistent path under an
  // allowed root used to be ALLOWED on the assumption spawn would fail with
  // ENOENT, but a symlink planted in the gap could escape the allowlist.
  // This test pins the post-fix behavior: nonexistent paths are rejected.
  test("nonexistent paths under allowed roots are rejected (BUG_AUDIT #002)", () => {
    const ghost = join(HOME, "Documents", `nonexistent-${Date.now()}-${Math.random()}`);
    expect(isAllowedCwd(ghost)).toBe(false);
  });
});
