import { test, expect, describe } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __processOnceForTestsWithDeps } from "@/lib/jsonl-watcher";

/**
 * BUG_AUDIT #085: each new event should produce exactly ONE gbrain write.
 * Previously processFileInner called kg.add() (which writes via KGStore._put)
 * AND gbrainPut() directly — two writes under different slugs per event.
 */
describe("jsonl-watcher coalesces duplicate gbrain writes (BUG_AUDIT #085)", () => {
  test("each event produces exactly one gbrain write", async () => {
    const writes: string[] = [];

    const path = join(
      tmpdir(),
      `watcher-coalesce-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`,
    );

    // A valid event line with required timestamp
    const line = JSON.stringify({
      type: "message",
      id: "evt-coalesce-1",
      sessionId: "sess-coalesce-1",
      timestamp: new Date().toISOString(),
      role: "assistant",
      content: "this is a non-trivial message for gbrain indexing",
    });
    await fs.writeFile(path, line + "\n", "utf8");

    await __processOnceForTestsWithDeps(path, {
      // Inject audit.record so bun's sqlite3 absence doesn't return isNew=false.
      auditRecord: () => true,
      gbrainPut: async (input) => {
        writes.push(input.slug);
      },
    });

    expect(writes.length).toBe(1);
  });
});
