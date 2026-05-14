/**
 * BUG_AUDIT regression tests for granola/local-db.ts.
 * Covers: #102 (participant emails preserved) and #103 (numeric date compare).
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import path from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { readTranscriptsSince, _resetWarnOnce } from "@/lib/granola/local-db";

let dir: string;
let prevRoot: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "granola-bug-audit-"));
  mkdirSync(dir, { recursive: true });
  prevRoot = process.env.GRANOLA_ROOT;
  process.env.GRANOLA_ROOT = dir;
  _resetWarnOnce();
});
afterEach(() => {
  if (prevRoot === undefined) delete process.env.GRANOLA_ROOT;
  else process.env.GRANOLA_ROOT = prevRoot;
  _resetWarnOnce();
  rmSync(dir, { recursive: true, force: true });
});

function writeCache(cache: unknown): void {
  writeFileSync(
    path.join(dir, "cache-v6.json"),
    JSON.stringify(cache),
    "utf8",
  );
}

describe("BUG_AUDIT #102 — participantsDetailed preserves emails", () => {
  test("creator + attendees emails are surfaced as { name, email }", async () => {
    writeCache({
      cache: {
        version: 6,
        state: {
          documents: {
            doc1: {
              id: "doc1",
              title: "Sync",
              created_at: "2026-05-01T10:00:00.000Z",
              notes_plain: "",
              people: {
                creator: { name: "Alice", email: "alice@x.com" },
                attendees: [
                  { name: "Bob", email: "bob@y.com" },
                  { name: "Carol", email: null },
                  { name: "", email: "ghost@z.com" },
                  { name: "", email: "" },
                ],
              },
            },
          },
          transcripts: {},
        },
      },
    });
    const r = await readTranscriptsSince("2026-01-01T00:00:00.000Z");
    expect(r).toHaveLength(1);
    const detailed = r[0].participantsDetailed;
    expect(detailed).toEqual([
      { name: "Alice", email: "alice@x.com" },
      { name: "Bob", email: "bob@y.com" },
      { name: "Carol", email: undefined },
      { name: "", email: "ghost@z.com" },
      // empty-name + empty-email row is dropped
    ]);
  });
});

describe("BUG_AUDIT #103 — numeric date compare for the watermark filter", () => {
  test("offset timestamps that lex-sort wrong still compare correctly", async () => {
    // 09:00 PT (-07:00) is 16:00Z. A lexical compare against 12:00Z
    // would put the PT entry AFTER the UTC one even though the
    // absolute instants are reversed. Numeric compare gets it right.
    writeCache({
      cache: {
        version: 6,
        state: {
          documents: {
            pt: {
              id: "pt",
              title: "PT meeting",
              created_at: "2026-05-01T09:00:00-07:00", // 16:00Z
              notes_plain: "",
              people: null,
            },
            utc: {
              id: "utc",
              title: "UTC meeting",
              created_at: "2026-05-01T12:00:00Z", // earlier instant
              notes_plain: "",
              people: null,
            },
          },
          transcripts: {},
        },
      },
    });
    // since = 2026-05-01T13:00:00Z. utc (12:00Z) is BEFORE since
    // and should be filtered out; pt (16:00Z) is AFTER and should be
    // included.
    const r = await readTranscriptsSince("2026-05-01T13:00:00.000Z");
    expect(r.map((t) => t.id)).toEqual(["pt"]);
  });

  test("returns numerically-ascending ordering even with mixed zones", async () => {
    writeCache({
      cache: {
        version: 6,
        state: {
          documents: {
            a: {
              id: "a",
              title: "A",
              created_at: "2026-05-01T20:00:00+02:00", // 18:00Z
              notes_plain: "",
              people: null,
            },
            b: {
              id: "b",
              title: "B",
              created_at: "2026-05-01T17:00:00Z",
              notes_plain: "",
              people: null,
            },
          },
          transcripts: {},
        },
      },
    });
    const r = await readTranscriptsSince("2026-01-01T00:00:00.000Z");
    expect(r.map((t) => t.id)).toEqual(["b", "a"]);
  });
});
