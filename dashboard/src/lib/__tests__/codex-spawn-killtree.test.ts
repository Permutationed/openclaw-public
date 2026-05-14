import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { killTree, runCodexOnce } from "@/lib/codex-spawn";

/**
 * BUG_AUDIT #039: On timeout, codex-spawn must kill the entire process tree
 * (including child tool subprocesses), not just the immediate child.
 *
 * Test strategy: assert that killTree is exported and callable with a pid,
 * and that it doesn't throw for non-existent pids (idempotent).
 * Also test that killTree calls are triggered on timeout via the injected
 * _killTree hook.
 */
describe("codex-spawn killTree (BUG_AUDIT #039)", () => {
  let origCodexBin: string | undefined;

  beforeEach(() => {
    origCodexBin = process.env.CODEX_BIN;
    // Use a guaranteed-missing binary so spawn fails immediately without
    // starting any real process.
    process.env.CODEX_BIN = "/nonexistent/codex-binary-killtree-test";
  });

  afterEach(() => {
    if (origCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = origCodexBin;
  });

  test("killTree is exported", () => {
    expect(typeof killTree).toBe("function");
  });

  test("killTree does not throw for a non-existent pid", async () => {
    // PID 999999 is unlikely to exist; killTree should be idempotent.
    await expect(killTree(999999)).resolves.toBeUndefined();
  });

  test("runCodexOnce wires _killTree to the timeout handler", async () => {
    const killedPids: number[] = [];

    // Point CODEX_BIN at /bin/cat so the child stays alive waiting for stdin
    // to close. The args will be: cat exec --color never - (cat reads files;
    // "-" means stdin which we will also write to). cat will block waiting for
    // stdin to EOF after we write the prompt. Since stdin is kept open until
    // child exits, cat will block for the full timeoutMs duration.
    // NOTE: cat may read stdin and then exit. Use /bin/sleep indirectly.
    // Actually the cleanest approach: use a shell script via CODEX_BIN.
    // spawn() with /bin/sleep gets args ["exec","--color","never","-"]
    // sleep parses "exec" as its first arg (time spec) — invalid → exits 1 quickly.
    // Use perl: perl -e "sleep 100" ignores all arguments after the script.
    // But perl is also not guaranteed. Use the simplest: /usr/bin/perl -e sleep
    // Actually simplest: point at /bin/bash and give it args that loop:
    // spawn("/bin/bash", ["exec", "--color", "never", "-"], {stdio:["pipe",...]})
    // bash with "exec" as first arg: bash will try to run bash as "exec" builtin
    // The only reliable way: create a wrapper script.
    // Let's just use /bin/sleep with a time large enough:
    // sleep args: exec --color never - → sleep tries to parse "exec" as time → error → exits immediately
    //
    // Best approach: write a temp script that sleeps and use it as CODEX_BIN.
    const { writeFileSync, chmodSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join: pathJoin } = await import("node:path");
    const scriptPath = pathJoin(tmpdir(), `codex-killtree-test-${Date.now()}.sh`);
    writeFileSync(scriptPath, "#!/bin/sh\nsleep 100\n", { mode: 0o755 });
    chmodSync(scriptPath, 0o755);
    process.env.CODEX_BIN = scriptPath;

    const result = await runCodexOnce("does not matter", {
      timeoutMs: 50,
      _killTree: async (pid: number) => {
        killedPids.push(pid);
      },
    });

    expect(result.timedOut).toBe(true);
    // _killTree must have been called with the child's pid
    expect(killedPids.length).toBeGreaterThan(0);
    expect(typeof killedPids[0]).toBe("number");
  });
});
