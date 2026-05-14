import { test, expect, describe, mock, beforeEach } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * D#7: when audit.record() throws on a line, the watcher must NOT advance
 * the persisted offset past that line. Next sweep retries the failed line.
 */
describe("D#7 jsonl-watcher audit failure preserves offset", () => {
  let auditRecordCalls = 0;
  let auditShouldThrowAfter = -1;
  const persistedOffsets = new Map<string, number>();

  beforeEach(() => {
    auditRecordCalls = 0;
    auditShouldThrowAfter = -1;
    persistedOffsets.clear();
    mock.module("@/lib/audit-log", () => ({
      getAudit: () => ({
        record: () => {
          const idx = auditRecordCalls;
          auditRecordCalls += 1;
          if (auditShouldThrowAfter >= 0 && idx >= auditShouldThrowAfter) {
            throw new Error("synthetic SQLite locked");
          }
          return true;
        },
        has: () => false,
        recent: () => [],
        recentSince: () => [],
        bySession: () => [],
        countSince: () => 0,
        countByActor: () => ({}),
        countDistinctSessionsSince: () => 0,
        search: () => [],
        getWatcherOffset: (path: string) => persistedOffsets.get(path) ?? 0,
        setWatcherOffset: (path: string, off: number) => {
          persistedOffsets.set(path, off);
        },
        allWatcherOffsets: () => Object.fromEntries(persistedOffsets),
      }),
      isAuditDegraded: () => false,
      AuditDegradedError: class extends Error {},
      assertAuditOrFail: () => undefined,
    }));
    mock.module("@/lib/mem0", () => ({ getKG: () => ({ add: async () => undefined }) }));
    mock.module("@/lib/gbrain", () => ({
      gbrainPut: async () => undefined,
      slugFromEvent: () => "slug",
    }));
  });

  test("audit failure on the first line leaves offset at 0", async () => {
    auditShouldThrowAfter = 0;
    const path = join(
      tmpdir(),
      `watcher-d7-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`,
    );
    const lines = [
      JSON.stringify({ type: "message", role: "user", content: "first", timestamp: "2026-05-01T12:00:00Z" }),
      JSON.stringify({ type: "message", role: "user", content: "second", timestamp: "2026-05-01T12:01:00Z" }),
    ];
    await fs.writeFile(path, lines.join("\n") + "\n", "utf8");

    const { __processOnceForTests } = await import("@/lib/jsonl-watcher");
    const { offsetAfter } = await __processOnceForTests(path);
    expect(offsetAfter).toBe(0);
    expect(persistedOffsets.get(path) ?? 0).toBe(0);
  });

  test("audit failure on the second line leaves offset at end of first line", async () => {
    auditShouldThrowAfter = 1;
    const path = join(
      tmpdir(),
      `watcher-d7b-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`,
    );
    const line1 = JSON.stringify({ type: "message", role: "user", content: "first", timestamp: "2026-05-01T12:00:00Z" });
    const line2 = JSON.stringify({ type: "message", role: "user", content: "second", timestamp: "2026-05-01T12:01:00Z" });
    await fs.writeFile(path, `${line1}\n${line2}\n`, "utf8");
    const expectedSafeOffset = Buffer.byteLength(line1, "utf8") + 1; // +LF

    const { __processOnceForTests } = await import("@/lib/jsonl-watcher");
    const { offsetAfter } = await __processOnceForTests(path);
    expect(offsetAfter).toBe(expectedSafeOffset);
    expect(persistedOffsets.get(path) ?? 0).toBe(expectedSafeOffset);
  });

  test("when audit succeeds for all lines, offset advances to file end", async () => {
    auditShouldThrowAfter = -1;
    const path = join(
      tmpdir(),
      `watcher-d7c-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`,
    );
    const line1 = JSON.stringify({ type: "message", role: "user", content: "first", timestamp: "2026-05-01T12:00:00Z" });
    const line2 = JSON.stringify({ type: "message", role: "user", content: "second", timestamp: "2026-05-01T12:01:00Z" });
    const content = `${line1}\n${line2}\n`;
    await fs.writeFile(path, content, "utf8");

    const { __processOnceForTests } = await import("@/lib/jsonl-watcher");
    const { offsetAfter } = await __processOnceForTests(path);
    expect(offsetAfter).toBe(Buffer.byteLength(content, "utf8"));
  });
});
