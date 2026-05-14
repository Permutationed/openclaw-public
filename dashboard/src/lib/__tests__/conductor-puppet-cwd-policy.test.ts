import { describe, expect, test } from "bun:test";

/**
 * BUG_AUDIT #041: puppetConductor must reject repoPath values that don't
 * pass the cwd-policy allow-list. Previously only existsSync was checked,
 * so callers could target arbitrary local paths like /etc or /tmp.
 */
describe("conductor-puppet cwd-policy (BUG_AUDIT #041)", () => {
  test("puppetConductor returns ok:false for repoPath outside allow-list (/etc)", async () => {
    const { puppetConductor } = await import("@/lib/conductor-puppet");
    const result = await puppetConductor("test prompt", {
      repoPath: "/etc",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/policy|allow|cwd/i);
  });

  test("puppetConductor returns ok:false for repoPath outside allow-list (/tmp)", async () => {
    const { puppetConductor } = await import("@/lib/conductor-puppet");
    const result = await puppetConductor("test prompt", {
      repoPath: "/tmp",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/policy|allow|cwd/i);
  });

  test("puppetConductor returns ok:false for repoPath that is / (root)", async () => {
    const { puppetConductor } = await import("@/lib/conductor-puppet");
    const result = await puppetConductor("test prompt", {
      repoPath: "/",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/policy|allow|cwd/i);
  });
});
