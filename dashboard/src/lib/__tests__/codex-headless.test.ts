import { test, expect, describe } from "bun:test";
import { runCodexExec } from "../codex-headless";

describe("runCodexExec (BUG #38)", () => {
  test("rejects oversize prompts with a clear error", async () => {
    const huge = "x".repeat(200_000);
    const r = await runCodexExec({ prompt: huge });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("prompt too large");
  });

  test("rejects empty / non-string prompt", async () => {
    // @ts-expect-error testing runtime guard
    const r = await runCodexExec({ prompt: undefined });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toBe("prompt required");
  });
});
