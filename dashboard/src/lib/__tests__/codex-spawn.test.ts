import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { runCodexOnce } from "../codex-spawn";

describe("runCodexOnce — BUG-D-69 dangerous-bypass auth gate", () => {
  let origFlag: string | undefined;
  let origCodexBin: string | undefined;

  beforeEach(() => {
    origFlag = process.env.CODEX_ALLOW_DANGEROUS;
    origCodexBin = process.env.CODEX_BIN;
    delete process.env.CODEX_ALLOW_DANGEROUS;
  });

  afterEach(() => {
    if (origFlag === undefined) delete process.env.CODEX_ALLOW_DANGEROUS;
    else process.env.CODEX_ALLOW_DANGEROUS = origFlag;
    if (origCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = origCodexBin;
  });

  test("throws when dangerous=true and CODEX_ALLOW_DANGEROUS is unset", async () => {
    await expect(
      runCodexOnce("hello", { dangerous: true, timeoutMs: 50 }),
    ).rejects.toThrow(/CODEX_ALLOW_DANGEROUS/);
  });

  test("throws when dangerous=true and CODEX_ALLOW_DANGEROUS is set to something other than '1'", async () => {
    process.env.CODEX_ALLOW_DANGEROUS = "true";
    await expect(
      runCodexOnce("hello", { dangerous: true, timeoutMs: 50 }),
    ).rejects.toThrow(/CODEX_ALLOW_DANGEROUS/);
  });

  test("does NOT throw at the gate when dangerous=true and CODEX_ALLOW_DANGEROUS=1 (spawn may fail downstream — that's OK)", async () => {
    process.env.CODEX_ALLOW_DANGEROUS = "1";
    // Point at a guaranteed-missing binary so we don't run real codex; the
    // child spawn will fail downstream — we don't care HOW, only that we
    // get past the env-flag check without throwing synchronously.
    process.env.CODEX_BIN = "/nonexistent/codex-binary-for-test";
    const r = await runCodexOnce("hello", {
      dangerous: true,
      timeoutMs: 100,
    });
    // We got a CodexResult, not an Error — that means the gate let us through.
    // (We don't assert anything about exitCode/stderr because spawn behavior
    // for missing binaries varies between Node and Bun; the only thing we're
    // verifying is that the env-flag check itself didn't throw.)
    expect(r).toBeDefined();
    expect(typeof r.exitCode).toBe("number");
  });

  test("does NOT throw when dangerous is false / unset, regardless of env flag", async () => {
    process.env.CODEX_BIN = "/nonexistent/codex-binary-for-test";
    const r = await runCodexOnce("hello", { timeoutMs: 100 });
    expect(r).toBeDefined();
    expect(typeof r.exitCode).toBe("number");
  });
});

