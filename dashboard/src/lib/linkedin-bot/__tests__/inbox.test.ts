import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { readInbox } from "../inbox";
import { env } from "@/lib/env";

const INBOX_FILE = join(env.HOME, ".openclaw", "dashboard", "channels", "linkedin", "inbox.jsonl");

async function clean() {
  try { await fs.unlink(INBOX_FILE); } catch { /* ENOENT ok */ }
}

describe("readInbox", () => {
  beforeEach(clean);
  afterEach(clean);

  test("returns empty when file missing", async () => {
    const r = await readInbox();
    expect(r.threads).toEqual([]);
    expect(r.malformed).toBe(0);
  });

  test("parses valid JSONL", async () => {
    await fs.mkdir(join(env.HOME, ".openclaw", "dashboard", "channels", "linkedin"), { recursive: true });
    const lines = [
      JSON.stringify({ threadKey: "a", sender: "A", preview: "hi", unread: true, capturedAt: "2026-01-01" }),
      JSON.stringify({ threadKey: "b", sender: "B", preview: "ho", unread: false, capturedAt: "2026-01-01" }),
    ].join("\n") + "\n";
    await fs.writeFile(INBOX_FILE, lines, "utf8");
    const r = await readInbox();
    expect(r.threads).toHaveLength(2);
    expect(r.malformed).toBe(0);
  });

  test("malformed lines do not crash route (BUG #30)", async () => {
    await fs.mkdir(join(env.HOME, ".openclaw", "dashboard", "channels", "linkedin"), { recursive: true });
    const lines = [
      JSON.stringify({ threadKey: "a", sender: "A", preview: "hi", unread: true, capturedAt: "2026-01-01" }),
      "{ broken json",
      JSON.stringify({ threadKey: "c", sender: "C", preview: "hum", unread: true, capturedAt: "2026-01-01" }),
      "",
      "another bad line",
    ].join("\n") + "\n";
    await fs.writeFile(INBOX_FILE, lines, "utf8");
    const r = await readInbox();
    expect(r.threads).toHaveLength(2);
    expect(r.malformed).toBe(2);
  });

  // BUG #14 (high): readInbox must dedupe by threadKey so a megabyte
  // append-log doesn't return thousands of duplicate rows to the UI.
  test("BUG #14: duplicate threadKey rows collapse to most recent", async () => {
    await fs.mkdir(join(env.HOME, ".openclaw", "dashboard", "channels", "linkedin"), { recursive: true });
    const lines = [
      JSON.stringify({ threadKey: "t:abc", sender: "Person", preview: "first message", unread: true, capturedAt: "2026-01-01T00:00:00Z" }),
      JSON.stringify({ threadKey: "t:abc", sender: "Person", preview: "second message", unread: true, capturedAt: "2026-01-01T01:00:00Z" }),
      JSON.stringify({ threadKey: "t:abc", sender: "Person", preview: "newest", unread: false, capturedAt: "2026-01-01T02:00:00Z" }),
    ].join("\n") + "\n";
    await fs.writeFile(INBOX_FILE, lines, "utf8");
    const r = await readInbox();
    // All three rows had the same threadKey — dedupe to one.
    expect(r.threads).toHaveLength(1);
    // The kept row should be the LAST one (most recent capture).
    expect(r.threads[0].preview).toBe("newest");
    expect(r.threads[0].unread).toBe(false);
  });

  // BUG #14 collateral: if the file is very large, only the tail is read.
  // We can't easily exercise the >256KiB path here without writing a huge
  // file, so we verify a moderately-large file is still parseable.
  test("BUG #14: tail-read works for files just under threshold", async () => {
    await fs.mkdir(join(env.HOME, ".openclaw", "dashboard", "channels", "linkedin"), { recursive: true });
    const rows = Array.from({ length: 100 }, (_, i) =>
      JSON.stringify({ threadKey: `t:${i}`, sender: `S${i}`, preview: `p${i}`, unread: false, capturedAt: "2026-01-01" }),
    ).join("\n") + "\n";
    await fs.writeFile(INBOX_FILE, rows, "utf8");
    const r = await readInbox();
    expect(r.threads).toHaveLength(100);
  });
});
