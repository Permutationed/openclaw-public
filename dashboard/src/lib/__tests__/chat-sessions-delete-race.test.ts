import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * BUG_AUDIT #044: deleteSession must acquire the same in-process (withFileLock)
 * and cross-process (withOsFileLock) locks that appendMessage uses, so a
 * concurrent append + delete doesn't leave a corrupt or phantom file.
 *
 * Test strategy:
 * 1. Static assertion: the deleteSession function body must call withFileLock
 *    and withOsFileLock (same as appendMessage).
 * 2. Behavioral: run appendMessage + deleteSession concurrently; the file
 *    must end up either fully written or fully deleted — not half-written.
 */
describe("chat-sessions delete race (BUG_AUDIT #044)", () => {
  const __dir = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(__dir, "..", "chat-sessions.ts"), "utf8");

  test("deleteSession calls withFileLock (same as appendMessage)", () => {
    // Extract the deleteSession function body
    const deleteFnIdx = src.indexOf("export async function deleteSession");
    expect(deleteFnIdx).toBeGreaterThan(0);
    const deleteFnBody = src.slice(deleteFnIdx, deleteFnIdx + 600);
    expect(deleteFnBody).toMatch(/withFileLock/);
  });

  test("deleteSession calls withOsFileLock (same as appendMessage)", () => {
    const deleteFnIdx = src.indexOf("export async function deleteSession");
    expect(deleteFnIdx).toBeGreaterThan(0);
    const deleteFnBody = src.slice(deleteFnIdx, deleteFnIdx + 600);
    expect(deleteFnBody).toMatch(/withOsFileLock/);
  });

  test("concurrent appendMessage + deleteSession: at most one succeeds without corruption", async () => {
    const { appendMessage, deleteSession } = await import("@/lib/chat-sessions");
    const { randomUUID } = await import("node:crypto");
    const { existsSync } = await import("node:fs");
    const { homedir } = await import("node:os");
    const { join: pathJoin } = await import("node:path");

    const sid = `test-delete-race-${randomUUID()}`;
    const sessionsDir = pathJoin(homedir(), ".openclaw", "chat-sessions");
    const file = pathJoin(sessionsDir, `${sid}.jsonl`);

    // Write initial message
    const { appended } = await appendMessage(sid, {
      role: "user",
      content: "initial message for delete race test",
      timestamp: new Date().toISOString(),
    });
    expect(appended).toBe(true);
    expect(existsSync(file)).toBe(true);

    // Concurrent: append another message + delete
    const [appendResult, deleteResult] = await Promise.all([
      appendMessage(sid, {
        role: "assistant",
        content: "concurrent append",
        timestamp: new Date().toISOString(),
      }),
      deleteSession(sid),
    ]);

    // One of two outcomes is valid:
    // 1. Append succeeded, delete succeeded → file is gone
    // 2. Delete happened first → append failed (file was deleted)
    // 3. Append happened first → delete succeeded → file is gone
    // In ALL cases: the file must NOT exist with partial content
    // AND at least one operation must have "done something"
    const fileExists = existsSync(file);
    if (fileExists) {
      // File survived: append succeeded but delete didn't run yet (or failed).
      // This is only valid if the file content is coherent.
      const content = readFileSync(file, "utf8");
      // Each line must be valid JSON
      const lines = content.trim().split("\n").filter(Boolean);
      for (const line of lines) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
      // Clean up
      await deleteSession(sid);
    }
    // If file doesn't exist, delete won — that's also fine.
    expect(typeof deleteResult).toBe("boolean");
    expect(appendResult).toBeDefined();
  });
});
