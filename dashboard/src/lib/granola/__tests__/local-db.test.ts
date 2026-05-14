import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import path from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { readTranscriptsSince, _resetWarnOnce } from "@/lib/granola/local-db";

const FIXTURE_ROOT = path.resolve(
  __dirname,
  "../__fixtures__/granola",
);

const NONEXISTENT_ROOT = path.resolve(
  __dirname,
  "../__fixtures__/does-not-exist-at-all",
);

// Helper: set GRANOLA_ROOT env var, run fn, restore
async function withGranolaRoot<T>(
  root: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = process.env.GRANOLA_ROOT;
  process.env.GRANOLA_ROOT = root;
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.GRANOLA_ROOT;
    } else {
      process.env.GRANOLA_ROOT = prev;
    }
  }
}

beforeEach(() => {
  _resetWarnOnce();
});

afterEach(() => {
  _resetWarnOnce();
});

describe("readTranscriptsSince", () => {
  test("returns [] when Granola root does not exist", async () => {
    const result = await withGranolaRoot(NONEXISTENT_ROOT, () =>
      readTranscriptsSince("2026-01-01T00:00:00.000Z"),
    );
    expect(result).toEqual([]);
  });

  test("returns transcripts with all fields when fixture has rows", async () => {
    const result = await withGranolaRoot(FIXTURE_ROOT, () =>
      readTranscriptsSince("2026-01-01T00:00:00.000Z"),
    );

    // Should return 3 valid docs (the malformed-date one is skipped)
    expect(result.length).toBe(3);

    const first = result[0];
    expect(first.id).toBe("aaaa0001-0000-0000-0000-000000000001");
    expect(first.title).toBe("Team Sync May 1");
    expect(first.startedAt).toBe("2026-05-01T10:00:00.000Z");
    expect(first.participants).toContain("Alice Smith");
    expect(first.participants).toContain("Bob Jones");
    expect(first.participants).toContain("Carol Lee");
    expect(first.text).toContain("Good morning everyone.");
    expect(first.text).toContain("Let us go over the roadmap.");
    expect(first.attendeeNotes).toBe("Discussed roadmap and hiring.");

    const second = result[1];
    expect(second.id).toBe("bbbb0002-0000-0000-0000-000000000002");
    expect(second.title).toBe("Investor Call May 3");
    expect(second.text).toContain("Thanks for joining our call.");
    expect(second.attendeeNotes).toBe("Series A discussion. Term sheet expected next week.");
  });

  test("filters transcripts by since correctly", async () => {
    // Since = May 2, so only May 3 and later should be included
    const result = await withGranolaRoot(FIXTURE_ROOT, () =>
      readTranscriptsSince("2026-05-02T00:00:00.000Z"),
    );

    // May 1 doc should be excluded
    expect(result.every((t) => t.startedAt >= "2026-05-02T00:00:00.000Z")).toBe(true);
    const ids = result.map((t) => t.id);
    expect(ids).not.toContain("aaaa0001-0000-0000-0000-000000000001");
    expect(ids).toContain("bbbb0002-0000-0000-0000-000000000002");
  });

  test("returns [] when since is after all transcripts", async () => {
    const result = await withGranolaRoot(FIXTURE_ROOT, () =>
      readTranscriptsSince("2030-01-01T00:00:00.000Z"),
    );
    expect(result).toEqual([]);
  });

  test("skips malformed rows (invalid date) and returns the valid ones", async () => {
    const result = await withGranolaRoot(FIXTURE_ROOT, () =>
      readTranscriptsSince("2026-01-01T00:00:00.000Z"),
    );
    // Fixture has 4 docs: 3 valid + 1 with created_at="not-a-valid-date"
    // The malformed one should be silently skipped
    const ids = result.map((t) => t.id);
    expect(ids).not.toContain("cccc0003-0000-0000-0000-000000000003");
    expect(result.length).toBe(3);
  });

  test("sorts results ascending by startedAt", async () => {
    const result = await withGranolaRoot(FIXTURE_ROOT, () =>
      readTranscriptsSince("2026-01-01T00:00:00.000Z"),
    );
    for (let i = 1; i < result.length; i++) {
      expect(result[i].startedAt >= result[i - 1].startedAt).toBe(true);
    }
  });

  test("doc with no transcript segments returns empty text", async () => {
    const result = await withGranolaRoot(FIXTURE_ROOT, () =>
      readTranscriptsSince("2026-01-01T00:00:00.000Z"),
    );
    const noTranscript = result.find(
      (t) => t.id === "dddd0004-0000-0000-0000-000000000004",
    );
    expect(noTranscript).toBeDefined();
    expect(noTranscript!.text).toBe("");
  });

  test("C#21: malformed segments (null elements) do NOT crash and yield a partial transcript", async () => {
    // Build a tiny fixture with a `null` segment alongside a valid one.
    const tmp = mkdtempSync(path.join(tmpdir(), "granola-c21-"));
    try {
      mkdirSync(tmp, { recursive: true });
      const cache = {
        cache: {
          version: 6,
          state: {
            documents: {
              "doc-c21": {
                id: "doc-c21",
                title: "C21 Doc",
                created_at: "2026-04-01T00:00:00.000Z",
                people: { creator: null, attendees: [] },
              },
            },
            transcripts: {
              "doc-c21": [
                null,
                {
                  id: "s-1",
                  document_id: "doc-c21",
                  start_timestamp: "2026-04-01T00:00:00.000Z",
                  end_timestamp: "2026-04-01T00:00:01.000Z",
                  text: "hello world",
                  source: "live",
                  is_final: true,
                  transcriber_user_id: null,
                },
                "not-an-object",
                42,
              ],
            },
          },
        },
      };
      writeFileSync(path.join(tmp, "cache-v6.json"), JSON.stringify(cache));
      const result = await withGranolaRoot(tmp, () =>
        readTranscriptsSince("2026-01-01T00:00:00.000Z"),
      );
      const c21 = result.find((t) => t.id === "doc-c21");
      expect(c21).toBeDefined();
      expect(c21!.text).toBe("hello world");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
