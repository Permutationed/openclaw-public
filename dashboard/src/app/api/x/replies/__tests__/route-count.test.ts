// BUG_AUDIT #057 — GET /api/x/replies must NOT readAll() to compute
// `sentToday`. With a long replies.jsonl history this scaled O(n) per
// poll (the dashboard polls every ~5s). The route now line-streams the
// JSONL with a substring prefilter and parses only candidate rows.
//
// We seed a temp JSONL fixture, point REPLIES_FILE at it via mock,
// stub getPending to return [], and assert sentToday counts only
// rows where status==="sent" AND sentAt >= startOfTodayUtcIso().

import { test, expect, describe, mock, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let tempDir: string;
let repliesPath: string;
const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

function utcMidnightIso(d: Date): string {
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0),
  ).toISOString();
}

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "x-replies-count-"));
  repliesPath = join(tempDir, "replies.jsonl");

  const now = new Date();
  const todayMidnightIso = utcMidnightIso(now);
  const yesterday = new Date(now.getTime() - 25 * 3600_000); // safely before today UTC

  const rows = [
    // 3 sent today
    { id: "s1", status: "sent", sentAt: new Date(Date.parse(todayMidnightIso) + 1000).toISOString() },
    { id: "s2", status: "sent", sentAt: new Date(Date.parse(todayMidnightIso) + 7200_000).toISOString() },
    { id: "s3", status: "sent", sentAt: now.toISOString() },
    // 2 sent yesterday — must NOT count
    { id: "y1", status: "sent", sentAt: yesterday.toISOString() },
    { id: "y2", status: "sent", sentAt: yesterday.toISOString() },
    // pending — must NOT count
    { id: "p1", status: "pending" },
    { id: "p2", status: "pending" },
    // error — must NOT count
    { id: "e1", status: "error", errorMessage: "x" },
    // skipped — must NOT count
    { id: "k1", status: "skipped" },
  ];
  // Trailing newline so the parser doesn't hit the buffer-tail branch
  // by accident — also include a torn line and a blank line at the end.
  const lines = rows.map((r) => JSON.stringify(r));
  // Include a blank line and a malformed JSON line — must be skipped.
  lines.push("");
  lines.push('{"status":"sent", torn-json');
  writeFileSync(repliesPath, lines.join("\n") + "\n", "utf8");

  // Mock the replies module so the route reads from our fixture path
  // and getPending returns []. We must NOT modify lib/x/replies.ts itself.
  mock.module("@/lib/x/replies", () => ({
    REPLIES_FILE: () => repliesPath,
    getPending: async () => [],
    readAll: async () => [],
    setSuggestionStatus: async () => null,
    transitionSuggestion: async () => ({ ok: false, reason: "not_found" }),
    updateSuggestion: async () => null,
    addMutedKeyword: async () => {},
  }));
});

afterAll(() => {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch { /* ignore */ }
});

describe("GET /api/x/replies — BUG_AUDIT #057 streaming sentToday count", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("counts only today's sent rows (3), ignoring pending/error/skipped/yesterday", async () => {
    const { GET } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/x/replies", {
      method: "GET",
      headers: {
        authorization: "Bearer test-token-for-route-tests-12345",
      },
    });
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sentToday: number; awaiting: number; pending: unknown[] };
    expect(body.sentToday).toBe(3);
    expect(body.awaiting).toBe(0);
    expect(body.pending).toEqual([]);
  });

  test("returns sentToday=0 when the JSONL file does not exist (ENOENT swallowed)", async () => {
    const ghostPath = join(tempDir, "does-not-exist.jsonl");
    mock.module("@/lib/x/replies", () => ({
      REPLIES_FILE: () => ghostPath,
      getPending: async () => [],
      readAll: async () => [],
      setSuggestionStatus: async () => null,
      transitionSuggestion: async () => ({ ok: false, reason: "not_found" }),
      updateSuggestion: async () => null,
      addMutedKeyword: async () => {},
    }));
    // Re-import to pick up the new mock for the count function.
    delete (globalThis as unknown as Record<string, unknown>)["__route_x_replies_cache"];
    const { GET } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/x/replies", {
      method: "GET",
      headers: {
        authorization: "Bearer test-token-for-route-tests-12345",
      },
    });
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sentToday: number };
    expect(body.sentToday).toBe(0);
  });
});
