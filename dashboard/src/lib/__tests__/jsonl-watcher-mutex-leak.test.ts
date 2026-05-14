// BUG_AUDIT #129 — the per-file processing mutex used to leak: every
// processed path left a chained Promise pinned in `fileLocks` forever, so
// long-running watchers grew the map unbounded. Cleanup now deletes the
// map entry once nobody else has chained on top.

import { test, expect, describe } from "bun:test";
import { __processFileForTests, __peekFileLockCountForTests } from "../jsonl-watcher";

describe("jsonl-watcher fileLocks — BUG_AUDIT #129", () => {
  test("map entry is deleted after the last chained processFile completes", async () => {
    const before = __peekFileLockCountForTests();
    // Use a path that doesn't exist — processFileInner returns early via
    // the statSync catch, but the mutex wrapper still runs the cleanup.
    await __processFileForTests("/tmp/nonexistent-jsonl-watcher-leak-test-1.jsonl");
    expect(__peekFileLockCountForTests()).toBe(before);
  });

  test("after concurrent processFile() calls drain, the map size returns to baseline", async () => {
    const before = __peekFileLockCountForTests();
    const path = "/tmp/nonexistent-jsonl-watcher-leak-test-2.jsonl";
    // Two concurrent calls — the second chains on top of the first, then
    // both should drain leaving the map at baseline.
    await Promise.all([
      __processFileForTests(path),
      __processFileForTests(path),
    ]);
    expect(__peekFileLockCountForTests()).toBe(before);
  });

  test("repeated sequential processFile() calls do not grow the map", async () => {
    const before = __peekFileLockCountForTests();
    for (let i = 0; i < 50; i += 1) {
      await __processFileForTests(`/tmp/nonexistent-jsonl-watcher-leak-test-${i}.jsonl`);
    }
    expect(__peekFileLockCountForTests()).toBe(before);
  });
});
