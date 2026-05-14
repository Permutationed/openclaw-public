import { test, expect, describe, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// No `mock.module()` here on purpose: bun's module mocks patch the global
// registry and persist across files in the same `bun test` process,
// breaking unrelated suites (e.g. email.test.ts can't see exports the
// mock factory doesn't list, email-campaign.test.ts inherits a synthetic
// readPacer). The single test below crashes the loop via filesystem
// failure (HOME points at a regular file), so the dispatch path is never
// reached — no need to stub sendViaOutlook or runLinkedInConnectPw.

let tempHome: string;
beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "pacer-worker-"));
  process.env.HOME = tempHome;
  for (const path of [
    "../worker",
    "../queue",
    "../settings",
    "../sources/leads",
    "../sources/ai-prompt",
  ]) {
    try { delete require.cache[require.resolve(path)]; } catch { /* ok */ }
  }
});

describe("worker startWorker / runLoop crash handling", () => {
  test("when runLoop throws, status flips running=false (not stuck on true)", async () => {
    // Force the loop to crash by pointing HOME at a regular file. Inside
    // readPacer, pacerDir() calls mkdirSync(`${HOME}/.openclaw/...`), which
    // throws ENOTDIR because `/etc/hosts` is not a directory. This avoids
    // `mock.module("@/lib/pacer/settings", ...)`, which patches the global
    // registry and (due to live ES bindings) leaks the synthetic readPacer
    // into every later test file in the same `bun test` process — most
    // visibly breaking pacer/sources/__tests__/email-campaign.test.ts.
    const oldHome = process.env.HOME;
    process.env.HOME = "/etc/hosts";
    try {
      delete require.cache[require.resolve("../worker")];
      const { startWorker, getWorkerStatus } = await import("../worker");
      const r = startWorker("email");
      expect(r.running).toBe(true);
      // Wait briefly for the loop to throw and the catch handler to flip running.
      for (let i = 0; i < 50; i += 1) {
        const s = getWorkerStatus("email");
        if (!s.running) break;
        await new Promise((res) => setTimeout(res, 20));
      }
      const final = getWorkerStatus("email");
      expect(final.running).toBe(false);
      expect(final.reason).toMatch(/loop crashed|ENOTDIR|disabled/i);
    } finally {
      process.env.HOME = oldHome;
    }
  });
});
