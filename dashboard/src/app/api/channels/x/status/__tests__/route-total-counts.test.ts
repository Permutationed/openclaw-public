// BUG_AUDIT #013: /api/channels/x/status historically reported
// `queueDepth`/`sentCount` from a 512KB tail-only slice of
// queue.jsonl/sent.jsonl, so operators saw queues "drained" once
// older rows scrolled off the tail. The fix adds a streaming
// line-counter (`countLines`, exported as `__countLinesForTest`) and
// reports `totalCounts` (full file) alongside `tailWindowCounts` (the
// existing 512KB slice). The legacy `queueDepth`/`sentCount` aliases
// are preserved for backwards-compat with Plan D consumers but now
// point at the totals (which is what they were trying to communicate
// all along).
//
// We exercise the count helper directly rather than the full GET
// handler — the handler depends on env.HOME + ensureBooted +
// reconcileXQueue, all of which need elaborate mocking; the helper
// is the load-bearing piece this commit adds.

import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { promises as fs } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { __countLinesForTest } from "../route";

const tmpRoot = mkdtempSync(join(tmpdir(), "openclaw-x-status-totals-"));

afterAll(() => {
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

describe("BUG_AUDIT #013 — countLines streams full file (no 512KB cap)", () => {
  test("returns the full line count for a >512KB jsonl file", async () => {
    // ~600 KB of JSONL — well over the 512 KB tail window the route
    // uses to load the displayed slice. Each row is ~80 bytes, so
    // 8000 rows → ~640 KB.
    const file = join(tmpRoot, "queue.jsonl");
    const rows: string[] = [];
    for (let i = 0; i < 8000; i += 1) {
      rows.push(
        JSON.stringify({
          kind: "post",
          body: `seed-${i}-padding-padding-padding-padding-padding`,
          createdAt: new Date(0).toISOString(),
        }),
      );
    }
    const text = rows.join("\n") + "\n";
    expect(text.length).toBeGreaterThan(512 * 1024);
    await fs.writeFile(file, text, "utf8");

    const total = await __countLinesForTest(file);
    expect(total).toBe(8000);
  });

  test("returns 0 for a missing file (best-effort, never throws)", async () => {
    const total = await __countLinesForTest(join(tmpRoot, "does-not-exist.jsonl"));
    expect(total).toBe(0);
  });

  test("ignores blank lines", async () => {
    const file = join(tmpRoot, "with-blanks.jsonl");
    await fs.writeFile(file, "{}\n\n   \n{}\n\n", "utf8");
    const total = await __countLinesForTest(file);
    expect(total).toBe(2);
  });
});

describe("BUG_AUDIT #013 — GET response shape includes totalCounts + tailWindowCounts", () => {
  // Source-level guarantee: the GET handler MUST emit the new
  // `totalCounts` and `tailWindowCounts` fields, and the deprecated
  // `queueDepth`/`sentCount` aliases MUST point at the totals
  // (mirroring `totalCounts.queue` / `totalCounts.sent`) so Plan D
  // consumers stay correct.
  test("response shape exposes totalCounts and tailWindowCounts", async () => {
    const src = await fs.readFile(
      "src/app/api/channels/x/status/route.ts",
      "utf8",
    );
    expect(src).toContain("totalCounts");
    expect(src).toContain("tailWindowCounts");
    // Aliases now sourced from totalCounts (not from the tail slice).
    expect(src).toMatch(/queueDepth:\s*totalCounts\.queue/);
    expect(src).toMatch(/sentCount:\s*totalCounts\.sent/);
  });
});
