import { test, expect, describe, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// We need to point chat-sessions at a temp HOME so its module-level dir
// constant resolves to scratch. Set it BEFORE importing the module.
const tmpHome = mkdtempSync(join(tmpdir(), "openclaw-test-"));
process.env.HOME = tmpHome;
// chat-sessions reads homedir() at module scope.
const { appendMessage, readMessages, listSessions, newSessionId } = await import(
  "../chat-sessions"
);

afterAll(() => {
  try { rmSync(tmpHome, { recursive: true, force: true }); } catch {}
});

describe("appendMessage", () => {
  test("rejects short ids and generates a fresh one", async () => {
    // safeId now requires length >= 8.
    const r = await appendMessage("abc", { role: "user", content: "hello", timestamp: new Date().toISOString() });
    expect(r.appended).toBe(true);
    // The generated id must satisfy length >= 8.
    expect(r.sessionId.length).toBeGreaterThanOrEqual(8);
    expect(r.sessionId).not.toBe("abc");
  });

  test("appends a message and reads it back", async () => {
    const id = newSessionId();
    const ts = new Date().toISOString();
    const r1 = await appendMessage(id, { role: "user", content: "hi", timestamp: ts });
    const r2 = await appendMessage(id, { role: "assistant", content: "hey", timestamp: ts });
    expect(r1.appended).toBe(true);
    expect(r2.appended).toBe(true);
    const msgs = await readMessages(id);
    expect(msgs.length).toBe(2);
    expect(msgs[0].content).toBe("hi");
    expect(msgs[1].content).toBe("hey");
  });

  test("concurrent appends to the same session are not lost", async () => {
    // 50 parallel appends must all land via withFileLock + withOsFileLock.
    const id = newSessionId();
    const ts = new Date().toISOString();
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        appendMessage(id, { role: "user", content: `m${i}`, timestamp: ts }),
      ),
    );
    const msgs = await readMessages(id, 100);
    expect(msgs.length).toBe(50);
    const contents = new Set(msgs.map((m) => m.content));
    expect(contents.size).toBe(50);
  });

  test("listSessions caches summaries by stat fingerprint", async () => {
    const id = newSessionId();
    await appendMessage(id, { role: "user", content: "first", timestamp: new Date().toISOString() });
    const list1 = await listSessions(50);
    const list2 = await listSessions(50);
    const got1 = list1.find((s) => s.sessionId === id);
    const got2 = list2.find((s) => s.sessionId === id);
    expect(got1?.preview).toBe("first");
    expect(got2?.preview).toBe("first");
    // Reference-equal for cached entries (same SummaryCacheEntry hit).
    expect(got1).toBe(got2);
  });
});

describe("safeId regression", () => {
  test("readMessages returns [] for IDs shorter than 8 chars", async () => {
    expect((await readMessages("a")).length).toBe(0);
    expect((await readMessages("ab")).length).toBe(0);
    expect((await readMessages("aaaaaaa")).length).toBe(0); // 7 chars
  });
});
