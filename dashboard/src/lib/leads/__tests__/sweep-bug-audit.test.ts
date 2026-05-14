/**
 * BUG_AUDIT regression tests for leads/sweep.ts.
 * Covers: #104 — per-account inbox cap shouldn't freeze ALL watermarks.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsDb } from "../db";
import { runSweep, type SweepDeps } from "../sweep";
import type { InboxMessage } from "../types";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "leads-sweep-bug-"));
  dbPath = join(dir, "leads.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function makeMsg(i: number, inbox: string): InboxMessage {
  const min = String(i % 60).padStart(2, "0");
  return {
    outlookMessageId: `${inbox}-msg-${i}`,
    outlookThreadId: null,
    receivedAt: `2026-05-04T10:${min}:00Z`,
    fromName: "X",
    fromEmail: `x${i}@y.com`,
    toEmails: [inbox],
    subject: "intro",
    bodyText: "hi",
    targetInbox: inbox,
  };
}

describe("BUG_AUDIT #104 — capped inbox doesn't freeze the other inbox's watermark", () => {
  it("inbox A returns LIMIT messages (capped), inbox B returns 1 (not capped); only A is held back", async () => {
    const db = openLeadsDb(dbPath);
    // 30 messages for inbox A (== readInboxLimit) — A is at the cap
    // 1 message for inbox B (well under the cap)
    const limit = 30;
    const aMsgs = Array.from({ length: limit }, (_, i) => makeMsg(i, "a@x.com"));
    const bMsgs = [makeMsg(0, "b@x.com")];
    const deps: SweepDeps = {
      probe: async () => ({ ok: true }),
      readInbox: async () => [...aMsgs, ...bMsgs],
      readInboxLimit: limit,
      classify: async () => ({
        category: "investor",
        confidence: 0.95,
        rationale: "ok",
        draftReply: null,
      }),
      enrich: async () => null,
      notifyHighConfidence: vi.fn(),
    };
    const r = await runSweep(db, deps);
    expect(r.ok).toBe(true);

    // Inbox A is at cap → its watermark should NOT be set yet.
    const wmA = db.getInboxWatermarkFor("a@x.com");
    expect(wmA).toBeNull();
    // Inbox B is NOT at cap → its watermark advances to its highest msg.
    const wmB = db.getInboxWatermarkFor("b@x.com");
    expect(wmB).toBe("2026-05-04T10:00:00Z");
    db.close();
  });

  it("when no inbox hits its cap, both watermarks advance", async () => {
    const db = openLeadsDb(dbPath);
    const aMsgs = [makeMsg(0, "a@x.com"), makeMsg(1, "a@x.com")];
    const bMsgs = [makeMsg(10, "b@x.com")];
    const deps: SweepDeps = {
      probe: async () => ({ ok: true }),
      readInbox: async () => [...aMsgs, ...bMsgs],
      readInboxLimit: 30,
      classify: async () => ({
        category: "investor",
        confidence: 0.95,
        rationale: "ok",
        draftReply: null,
      }),
      enrich: async () => null,
      notifyHighConfidence: vi.fn(),
    };
    await runSweep(db, deps);
    expect(db.getInboxWatermarkFor("a@x.com")).toBe("2026-05-04T10:01:00Z");
    expect(db.getInboxWatermarkFor("b@x.com")).toBe("2026-05-04T10:10:00Z");
    db.close();
  });
});
