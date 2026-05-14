import { test, expect, describe } from "bun:test";
import { buildWatcherOptions, computeConsumedBytes, mapJsonlLineToEvent } from "@/lib/jsonl-watcher";

describe("buildWatcherOptions (BUG: chokidar usePolling on macOS pinned CPU)", () => {
  test("on darwin, polling is disabled (FSEvents path)", () => {
    const opts = buildWatcherOptions("darwin");
    // chokidar treats absence of usePolling as default = false → FSEvents.
    expect(opts?.usePolling).toBeUndefined();
    expect(opts?.interval).toBeUndefined();
    expect(opts?.binaryInterval).toBeUndefined();
    // awaitWriteFinish.pollInterval was raised from 50 → 200 ms.
    expect(
      (opts as { awaitWriteFinish?: { pollInterval?: number } }).awaitWriteFinish?.pollInterval,
    ).toBe(200);
  });

  test("on linux, polling stays enabled (no FSEvents)", () => {
    const opts = buildWatcherOptions("linux");
    expect(opts?.usePolling).toBe(true);
    expect(opts?.interval).toBe(1500);
  });
});

describe("computeConsumedBytes (BUG: CRLF off-by-one drifted offsets)", () => {
  test("LF terminator: bytes = total file size", () => {
    const buf = Buffer.from("line one\nline two\nline three\n", "utf8");
    expect(computeConsumedBytes(buf)).toBe(buf.length);
  });

  test("CRLF terminator: bytes = total file size", () => {
    // CRLF must count as 2 bytes, otherwise reads drift mid-line.
    const buf = Buffer.from("line one\r\nline two\r\nline three\r\n", "utf8");
    expect(computeConsumedBytes(buf)).toBe(buf.length);
  });

  test("partial trailing line is left for next pass", () => {
    const buf = Buffer.from("complete\nin-progress", "utf8");
    expect(computeConsumedBytes(buf)).toBe("complete\n".length);
  });

  test("partial trailing line after CRLF block", () => {
    const buf = Buffer.from("complete\r\nin-progress", "utf8");
    expect(computeConsumedBytes(buf)).toBe("complete\r\n".length);
  });

  test("empty buf returns 0", () => {
    expect(computeConsumedBytes(Buffer.alloc(0))).toBe(0);
  });

  test("multi-byte UTF-8 lines have correct byte length advance", () => {
    // emoji + CJK lines, each followed by LF.
    const buf = Buffer.from("hello 🌍\n你好世界\n", "utf8");
    expect(computeConsumedBytes(buf)).toBe(buf.length);
  });
});

describe("synthetic eventId is deterministic (BUG: process-local counter caused re-ingest dupes)", () => {
  test("two calls with same (filePath, lineOffset) yield the same id", () => {
    // Synthetic id must be deterministic so audit dedupe survives a re-ingest after restart.
    const raw = { type: "message", role: "user", content: "hi", timestamp: "2026-05-01T12:00:00Z" };
    const a = mapJsonlLineToEvent(raw, "/tmp/foo.jsonl", 100);
    const b = mapJsonlLineToEvent(raw, "/tmp/foo.jsonl", 100);
    expect(a?.id).toBe(b!.id);
    // And: different offset on the same file gives a different id.
    const c = mapJsonlLineToEvent(raw, "/tmp/foo.jsonl", 200);
    expect(c?.id).not.toBe(a?.id);
  });

  test("explicit id from raw payload is preserved", () => {
    const raw = { type: "message", id: "explicit-42", role: "user", content: "hi", timestamp: "2026-05-01T12:00:00Z" };
    const e = mapJsonlLineToEvent(raw, "/tmp/foo.jsonl", 999);
    expect(e?.id).toBe("explicit-42");
  });
});
