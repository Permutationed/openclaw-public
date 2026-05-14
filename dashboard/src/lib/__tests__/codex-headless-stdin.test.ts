import { test, expect, describe, mock, beforeEach } from "bun:test";

describe("runCodexExec — prompt via stdin not args (BUG_AUDIT #035)", () => {
  let capturedBin: string | undefined;
  let capturedArgs: string[] | undefined;
  let capturedBody: string | undefined;

  beforeEach(() => {
    capturedBin = undefined;
    capturedArgs = undefined;
    capturedBody = undefined;

    mock.module("../spawn-safe", () => ({
      spawnWithStdinBody: async (
        bin: string,
        args: string[],
        body: string,
      ) => {
        capturedBin = bin;
        capturedArgs = args;
        capturedBody = body;
        return { stdout: "", stderr: "", code: 0, argv: [bin, ...args] };
      },
    }));
  });

  test("prompt is NOT in argv but IS passed as stdin body", async () => {
    const { runCodexExec } = await import("../codex-headless");
    const MY_SECRET_PROMPT = "MY-SECRET-PROMPT-TEXT";
    await runCodexExec({ prompt: MY_SECRET_PROMPT });

    // The prompt must NOT appear in the spawned argv
    expect(capturedArgs).toBeDefined();
    const allArgs = capturedArgs ?? [];
    const promptInArgs = allArgs.some((a) =>
      a.includes(MY_SECRET_PROMPT),
    );
    expect(promptInArgs).toBe(false);

    // The prompt MUST be the stdin body
    expect(capturedBody).toBe(MY_SECRET_PROMPT);
  });

  test("argv ends with '-' (stdin sentinel), not the prompt text", async () => {
    const { runCodexExec } = await import("../codex-headless");
    await runCodexExec({ prompt: "some-prompt" });

    expect(capturedArgs).toBeDefined();
    const args = capturedArgs ?? [];
    // Last arg after '--' should be '-' (stdin), not the prompt
    const dashIdx = args.indexOf("--");
    expect(dashIdx).toBeGreaterThanOrEqual(0);
    expect(args[dashIdx + 1]).toBe("-");
  });
});
