import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * H2 fix: both /api/actions/claude AND the chat tool path must enforce the
 * SAME cwd allow-list. The shared helper lives at lib/cwd-policy.ts.
 */
describe("H2 — cwd allow-list shared between actions/claude and chat tools", () => {
  test("/api/actions/claude imports cwd-policy", () => {
    const src = readFileSync(
      join(process.cwd(), "src/app/api/actions/claude/route.ts"),
      "utf8",
    );
    expect(src).toContain('from "@/lib/cwd-policy"');
    expect(src).toContain("isAllowedCwd");
    expect(src).toContain("ALLOWED_CWD_DESCRIPTION");
    // The duplicate hard-coded prefix array is gone — we only want one
    // source of truth.
    expect(src).not.toMatch(/CWD_ALLOWED_PREFIXES/);
  });

  test("/api/chat imports cwd-policy and gates resolveProjectCwd", () => {
    const src = readFileSync(
      join(process.cwd(), "src/app/api/chat/route.ts"),
      "utf8",
    );
    expect(src).toContain('from "@/lib/cwd-policy"');
    expect(src).toContain("isAllowedCwd");
    // The wrapper around resolveProjectCwdInner must apply the gate.
    expect(src).toMatch(
      /resolveProjectCwdInner[\s\S]*?isAllowedCwd\(inner\.path\)/,
    );
  });
});
