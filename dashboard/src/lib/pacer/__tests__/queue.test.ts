import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// queue.ts uses `process.env.HOME` directly (not the env module), so the
// override has to land on process.env before each test.
let tmpRoot: string;
let prevHome: string | undefined;

import { readQueue, queueFilePath } from "../queue";

beforeEach(() => {
  prevHome = process.env.HOME;
  tmpRoot = mkdtempSync(join(tmpdir(), "pacer-queue-"));
  process.env.HOME = tmpRoot;
  mkdirSync(join(tmpRoot, ".openclaw", "dashboard", "channels", "x"), {
    recursive: true,
  });
});
afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("[D-B1 D-36] appendSent acquires both in-process + OS file lock", () => {
  test("two concurrent appendSent calls produce two distinct, well-formed JSON lines", async () => {
    const { appendSent, sentFilePath } = await import("../queue");
    const big = "x".repeat(8 * 1024); // > PIPE_BUF; would interleave without locking
    const item1 = {
      id: "concurrent-1",
      recipient: "a@b.c",
      body: big,
      vendor: "outlook-applescript",
      status: "sent" as const,
      createdAt: new Date().toISOString(),
      sentAt: new Date().toISOString(),
    };
    const item2 = {
      id: "concurrent-2",
      recipient: "c@d.e",
      body: big,
      vendor: "outlook-applescript",
      status: "sent" as const,
      createdAt: new Date().toISOString(),
      sentAt: new Date().toISOString(),
    };
    // Need the channel dir to exist before appendSent — sentFilePath is
    // co-located with the queue dir which is auto-created at import time.
    sentFilePath("email"); // ensures dir exists

    await Promise.all([appendSent("email", item1), appendSent("email", item2)]);

    const fs = await import("node:fs");
    const raw = fs.readFileSync(sentFilePath("email"), "utf8");
    const lines = raw.split("\n").filter((l) => l.trim());
    expect(lines.length).toBe(2);
    // Each line is valid JSON (no interleaved bytes).
    const parsed = lines.map((l) => JSON.parse(l) as { id: string });
    const ids = parsed.map((p) => p.id).sort();
    expect(ids).toEqual(["concurrent-1", "concurrent-2"]);
  });
});

describe("readQueue — corrupt JSONL resilience (BUG-A1-13)", () => {
  test("survives a single corrupt line and returns the valid rows", () => {
    const file = queueFilePath("x");
    writeFileSync(
      file,
      [
        JSON.stringify({ id: "1", body: "first", vendor: "browser", status: "queued", createdAt: "x", recipient: "" }),
        "{not valid json",
        JSON.stringify({ id: "2", body: "second", vendor: "browser", status: "queued", createdAt: "x", recipient: "" }),
      ].join("\n") + "\n",
    );
    const rows = readQueue("x");
    expect(rows.map((r) => r.id)).toEqual(["1", "2"]);
  });

  test("returns [] on file not found (no throw)", () => {
    const rows = readQueue("x");
    expect(rows).toEqual([]);
  });

  test("returns [] on empty file", () => {
    writeFileSync(queueFilePath("x"), "");
    const rows = readQueue("x");
    expect(rows).toEqual([]);
  });

  test("multiple corrupt lines: keeps every healthy row", () => {
    const file = queueFilePath("x");
    writeFileSync(
      file,
      [
        "junk1",
        JSON.stringify({ id: "a", body: "ok", vendor: "browser", status: "queued", createdAt: "x", recipient: "" }),
        "junk2",
        JSON.stringify({ id: "b", body: "ok", vendor: "browser", status: "queued", createdAt: "x", recipient: "" }),
        "junk3",
      ].join("\n") + "\n",
    );
    const rows = readQueue("x");
    expect(rows.map((r) => r.id)).toEqual(["a", "b"]);
  });
});
