// BUG_AUDIT #046 — runCodexOnce honors opts.skipGitCheck.

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCodexOnce } from "../codex-spawn";

const FIXTURE = `${import.meta.dir}/fixtures/echo-argv.sh`;

describe("runCodexOnce — BUG_AUDIT #046 skipGitCheck flag", () => {
  let origCodexBin: string | undefined;
  let origEchoOut: string | undefined;
  let tmpDir: string;
  let outPath: string;

  beforeEach(() => {
    origCodexBin = process.env.CODEX_BIN;
    origEchoOut = process.env.CODEX_SPAWN_ECHO_OUT;
    tmpDir = mkdtempSync(join(tmpdir(), "codex-spawn-test-"));
    outPath = join(tmpDir, "argv.txt");
    process.env.CODEX_BIN = FIXTURE;
    process.env.CODEX_SPAWN_ECHO_OUT = outPath;
  });

  afterEach(() => {
    if (origCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = origCodexBin;
    if (origEchoOut === undefined) delete process.env.CODEX_SPAWN_ECHO_OUT;
    else process.env.CODEX_SPAWN_ECHO_OUT = origEchoOut;
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  function readArgs(): string {
    return readFileSync(outPath, "utf8");
  }

  test("omits --skip-git-repo-check by default (skipGitCheck unset)", async () => {
    const r = await runCodexOnce("hello", { timeoutMs: 5_000 });
    expect(r.exitCode).toBe(0);
    const args = readArgs();
    expect(args).toContain("exec");
    expect(args).not.toContain("--skip-git-repo-check");
  });

  test("omits --skip-git-repo-check when skipGitCheck:false", async () => {
    const r = await runCodexOnce("hello", { skipGitCheck: false, timeoutMs: 5_000 });
    expect(r.exitCode).toBe(0);
    const args = readArgs();
    expect(args).toContain("exec");
    expect(args).not.toContain("--skip-git-repo-check");
  });

  test("includes --skip-git-repo-check when skipGitCheck:true", async () => {
    const r = await runCodexOnce("hello", { skipGitCheck: true, timeoutMs: 5_000 });
    expect(r.exitCode).toBe(0);
    const args = readArgs();
    expect(args).toContain("--skip-git-repo-check");
  });
});
