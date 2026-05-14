import { test, expect, describe, mock, beforeEach } from "bun:test";

describe("puppetConductor — prompt via temp file not deeplink URL (BUG_AUDIT #040)", () => {
  let capturedOpenArgs: string[] = [];

  beforeEach(() => {
    capturedOpenArgs = [];

    // Mock child_process so execFile calls to /usr/bin/open are intercepted
    mock.module("node:child_process", () => ({
      execFile: (
        file: string,
        args: string[],
        _opts: unknown,
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        if (file === "/usr/bin/open") {
          capturedOpenArgs = args ?? [];
        }
        // Resolve immediately (simulate success)
        cb(null, { stdout: "", stderr: "" });
      },
      // Keep promisify working by exporting it as a passthrough
    }));

    // Also mock promisify so execFileP resolves properly
    mock.module("node:util", () => ({
      promisify:
        (fn: Function) =>
        (...args: unknown[]) =>
          new Promise((resolve, reject) => {
            fn(...args, (err: unknown, result: unknown) => {
              if (err) reject(err);
              else resolve(result);
            });
          }),
    }));
  });

  test("prompt does NOT appear in the URL passed to /usr/bin/open (short prompt)", async () => {
    const { puppetConductor } = await import("../conductor-puppet");
    const SECRET_PROMPT = "SECRET-PROMPT-DO-NOT-LEAK-IN-URL";

    await puppetConductor(SECRET_PROMPT, { screenshot: false });

    // The args passed to /usr/bin/open must not contain the prompt text
    const urlArg = capturedOpenArgs.find((a) =>
      a.startsWith("conductor://"),
    );
    expect(urlArg).toBeDefined();
    expect(urlArg ?? "").not.toContain(SECRET_PROMPT);
  });

  test("prompt does NOT appear in URL for long (asPlan) prompt path", async () => {
    const { puppetConductor } = await import("../conductor-puppet");
    // A prompt long enough to force the asPlan path (> 2048 bytes)
    const LONG_PROMPT = "SECRET-LONG-PROMPT-".repeat(200);

    await puppetConductor(LONG_PROMPT, { screenshot: false });

    const urlArg = capturedOpenArgs.find((a) =>
      a.startsWith("conductor://"),
    );
    expect(urlArg).toBeDefined();
    expect(urlArg ?? "").not.toContain(LONG_PROMPT);
  });
});
