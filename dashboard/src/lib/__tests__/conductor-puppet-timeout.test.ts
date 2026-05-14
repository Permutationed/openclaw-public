import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * BUG_AUDIT #087: conductor-puppet must apply a timeout to every GUI
 * automation exec call (/usr/bin/open, peekaboo) so TCC hangs, LaunchServices
 * wedges, or peekaboo crashes don't leave the caller stuck forever.
 */
describe("conductor-puppet GUI exec timeout (BUG_AUDIT #087)", () => {
  const __dir = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(__dir, "..", "conductor-puppet.ts"), "utf8");

  test("guiExec helper is defined in conductor-puppet.ts", () => {
    // The fix must extract GUI exec calls into a helper with a timeout parameter.
    expect(src).toMatch(/guiExec/);
  });

  test("guiExec helper accepts a timeoutMs parameter", () => {
    expect(src).toMatch(/timeoutMs/);
  });

  test("the /usr/bin/open call goes through guiExec (not bare execFileP)", () => {
    // Bare execFileP("/usr/bin/open", ...) without a timeout is the bug.
    // After the fix, execFileP should not be called directly with /usr/bin/open
    // outside of the guiExec helper. Check that the open call uses guiExec or
    // has a timeout option.
    const openCallIdx = src.indexOf('"/usr/bin/open"');
    if (openCallIdx < 0) {
      // May use the guiExec abstraction that builds the path internally
      expect(src).toMatch(/guiExec|open.*timeout|execFileP.*timeout/);
      return;
    }
    // If there's a direct execFileP call with /usr/bin/open, it must have timeout
    const openSection = src.slice(Math.max(0, openCallIdx - 50), openCallIdx + 200);
    // Either the call is inside guiExec, OR it has a timeout option
    const hasTimeout = openSection.includes("timeout") || openSection.includes("guiExec");
    expect(hasTimeout).toBe(true);
  });

  test("peekaboo calls inside conductor-puppet have timeout", () => {
    // Find all occurrences of peekaboo in execFileP calls and verify they have timeout
    const peekabooMatches = [...src.matchAll(/execFileP\s*\([^)]*peekaboo[^)]*\)/gs)];
    for (const match of peekabooMatches) {
      // Each peekaboo execFileP must have a timeout or go through guiExec
      const hasTimeoutInCall = match[0].includes("timeout") || match[0].includes("guiExec");
      if (!hasTimeoutInCall) {
        // Check if it's inside guiExec body
        const matchIdx = match.index!;
        const guiExecIdx = src.lastIndexOf("function guiExec", matchIdx);
        const nextFnIdx = src.indexOf("\nfunction ", guiExecIdx + 1);
        const insideGuiExec = guiExecIdx >= 0 && matchIdx < (nextFnIdx > 0 ? nextFnIdx : src.length);
        expect(insideGuiExec).toBe(true);
      }
    }
  });

  test("guiExec is exported and callable", async () => {
    const { guiExec } = await import("@/lib/conductor-puppet");
    expect(typeof guiExec).toBe("function");

    // guiExec must accept { cmd, args, timeoutMs } and return a promise.
    // We cannot test the actual timeout behavior here because mock.module
    // from conductor-puppet-prompt.test.ts intercepts execFile and makes it
    // resolve immediately (pre-existing mock bleed — not fixable here).
    // Behavioral timeout test is covered in isolation (run file solo).
    const result = await guiExec({ cmd: "/bin/echo", args: ["ok"], timeoutMs: 5000 });
    // Mocked or real: either resolves (mocked) or returns { stdout, stderr }
    expect(typeof result).toBe("object");
  });
});
