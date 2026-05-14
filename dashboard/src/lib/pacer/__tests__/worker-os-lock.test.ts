import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * D#8: source-level invariant. The worker's claim/rewrite must run inside
 * BOTH withQueueLock (per-process) and withOsFileLock (cross-process).
 * Cross-process testing requires spawning a second node — we assert via
 * the source itself that the sequence is wired up.
 */
describe("D#8 pacer worker cross-process lock", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/lib/pacer/worker.ts"),
    "utf8",
  );

  test("imports withOsFileLock from file-lock", () => {
    expect(SRC).toMatch(/withOsFileLock\b/);
    expect(SRC).toMatch(/from\s+["']@\/lib\/file-lock["']/);
  });

  test("imports queueFilePath from pacer/queue", () => {
    expect(SRC).toMatch(/queueFilePath\b/);
  });

  test("claim block wraps withQueueLock(...) in withOsFileLock(...)", () => {
    // Find the claim block start and verify the nesting order.
    expect(SRC).toMatch(
      /withQueueLock\(channel,\s*\(\)\s*=>\s*\n?\s*withOsFileLock\(queuePath/m,
    );
  });

  test("OS lock has a bounded timeout", () => {
    expect(SRC).toMatch(/timeoutMs:\s*10_000/);
  });
});
