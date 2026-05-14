// dashboard/src/lib/leads/__tests__/sweep.test.ts
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsDb } from "../db";
import { runSweep, type SweepDeps } from "../sweep";
import type { InboxMessage } from "../types";

let dir: string;
let dbPath: string;

const sampleInvestor: InboxMessage = {
  outlookMessageId: "ol-1", outlookThreadId: null, receivedAt: "2026-05-01T10:00:00Z",
  fromName: "VC", fromEmail: "vc@a16z.com", toEmails: ["owner@astraea.example"],
  subject: "intro", bodyText: "want to chat",
};
const sampleNewsletter: InboxMessage = {
  outlookMessageId: "ol-2", outlookThreadId: null, receivedAt: "2026-05-01T10:01:00Z",
  fromName: "Bookstore", fromEmail: "shop@em.efollett.com", toEmails: ["owner@astraea.example"],
  subject: "save 10%", bodyText: "deals!",
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "leads-sweep-"));
  dbPath = join(dir, "leads.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("runSweep", () => {
  it("blocks when probe fails", async () => {
    const db = openLeadsDb(dbPath);
    const deps: SweepDeps = {
      probe: async () => ({ ok: false, reason: "FAIL not classic" }),
      readInbox: vi.fn(),
      classify: vi.fn(),
      enrich: vi.fn(),
      notifyHighConfidence: vi.fn(),
    };
    const r = await runSweep(db, deps);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("FAIL");
    expect(deps.readInbox).not.toHaveBeenCalled();
    db.close();
  });

  it("filters muted senders before classifying", async () => {
    const db = openLeadsDb(dbPath);
    const { seedDefaultMutes } = await import("../mute");
    seedDefaultMutes(db);
    const classify = vi.fn();
    const deps: SweepDeps = {
      probe: async () => ({ ok: true }),
      readInbox: async () => [sampleInvestor, sampleNewsletter],
      classify,
      enrich: async () => null,
      notifyHighConfidence: vi.fn(),
    };
    classify.mockResolvedValue({ category: "investor", confidence: 0.95, rationale: "vc partner", draftReply: "thanks" });
    const r = await runSweep(db, deps);
    expect(r.ok).toBe(true);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0][1]).toEqual(sampleInvestor);
    expect(db.listLeads({ action: "pending" }).length).toBe(1);
    db.close();
  });

  it("does NOT auto-send anything", async () => {
    const db = openLeadsDb(dbPath);
    const sendSpy = vi.fn();
    const deps: SweepDeps = {
      probe: async () => ({ ok: true }),
      readInbox: async () => [sampleInvestor],
      classify: async () => ({ category: "investor", confidence: 0.99, rationale: "vc partner", draftReply: "yo" }),
      enrich: async () => null,
      notifyHighConfidence: vi.fn(),
      sendEmail: sendSpy as any,
    };
    await runSweep(db, deps);
    expect(sendSpy).not.toHaveBeenCalled();
    db.close();
  });

  it("notifies high-confidence leads via injected notifier", async () => {
    const db = openLeadsDb(dbPath);
    const notifier = vi.fn().mockResolvedValue(undefined);
    const deps: SweepDeps = {
      probe: async () => ({ ok: true }),
      readInbox: async () => [sampleInvestor],
      classify: async () => ({ category: "investor", confidence: 0.95, rationale: "", draftReply: "x" }),
      enrich: async () => null,
      notifyHighConfidence: notifier,
    };
    await runSweep(db, deps);
    expect(notifier).toHaveBeenCalledOnce();
    db.close();
  });

  it("dedupes — re-running on same inbox doesn't double-insert", async () => {
    const db = openLeadsDb(dbPath);
    const deps: SweepDeps = {
      probe: async () => ({ ok: true }),
      readInbox: async () => [sampleInvestor],
      classify: async () => ({ category: "investor", confidence: 0.95, rationale: "", draftReply: "x" }),
      enrich: async () => null,
      notifyHighConfidence: vi.fn(),
    };
    await runSweep(db, deps);
    await runSweep(db, deps);
    expect(db.listLeads({ action: "pending" }).length).toBe(1);
    db.close();
  });

  it("only classifies the latest inbound message in an Outlook thread", async () => {
    const db = openLeadsDb(dbPath);
    const older: InboxMessage = {
      ...sampleInvestor,
      outlookMessageId: "thread-old",
      outlookThreadId: "thread-1",
      receivedAt: "2026-05-01T10:00:00Z",
      bodyText: "older note",
    };
    const newer: InboxMessage = {
      ...sampleInvestor,
      outlookMessageId: "thread-new",
      outlookThreadId: "thread-1",
      receivedAt: "2026-05-01T10:05:00Z",
      bodyText: "newer note",
    };
    const classify = vi.fn().mockResolvedValue({
      category: "investor",
      confidence: 0.95,
      rationale: "vc partner",
      draftReply: "thanks",
    });
    const deps: SweepDeps = {
      probe: async () => ({ ok: true }),
      readInbox: async () => [older, newer],
      classify,
      enrich: async () => null,
      notifyHighConfidence: vi.fn(),
    };
    await runSweep(db, deps);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0][1].outlookMessageId).toBe("thread-new");
    expect(db.listLeads({ action: "pending" })[0].outlookMessageId).toBe("thread-new");
    db.close();
  });

  it("skips draft generation when Outlook shows a later outbound reply", async () => {
    const db = openLeadsDb(dbPath);
    const classify = vi.fn().mockResolvedValue({
      category: "investor",
      confidence: 0.95,
      rationale: "vc partner",
      draftReply: "thanks",
    });
    const deps: SweepDeps = {
      probe: async () => ({ ok: true }),
      readInbox: async () => [{ ...sampleInvestor, hasLaterOutbound: true }],
      classify,
      enrich: async () => null,
      notifyHighConfidence: vi.fn(),
    };
    await runSweep(db, deps);
    expect(classify).toHaveBeenCalledTimes(0);
    expect(db.listLeads({ action: "pending" })).toHaveLength(0);
    db.close();
  });

  it("advances inbox watermark to highest receivedAt seen", async () => {
    const db = openLeadsDb(dbPath);
    const deps: SweepDeps = {
      probe: async () => ({ ok: true }),
      readInbox: async () => [sampleInvestor, { ...sampleNewsletter, receivedAt: "2026-05-01T10:05:00Z" }],
      classify: async () => ({ category: "investor", confidence: 0.95, rationale: "", draftReply: "x" }),
      enrich: async () => null,
      notifyHighConfidence: vi.fn(),
    };
    await runSweep(db, deps);
    expect(db.getInboxWatermark()).toBe("2026-05-01T10:05:00Z");
    db.close();
  });

  // ---------------------------------------------------------------------
  // B-1: transient classifier outages must hold the watermark
  // B-2: thrown classifier must not become a real lead
  // ---------------------------------------------------------------------
  it("B-1: holds watermark behind a transient (cap-hit) row so next sweep retries it", async () => {
    const db = openLeadsDb(dbPath);
    const investorEarly: InboxMessage = {
      ...sampleInvestor,
      outlookMessageId: "ol-early",
      outlookThreadId: "thread-early",
      receivedAt: "2026-05-01T10:00:00Z",
    };
    const investorLate: InboxMessage = {
      ...sampleInvestor,
      outlookMessageId: "ol-late",
      outlookThreadId: "thread-late",
      receivedAt: "2026-05-01T10:05:00Z",
    };
    // First call: transient (cap-hit), Second call: real classification.
    const classify = vi.fn()
      .mockResolvedValueOnce({ category: "system", confidence: 0, rationale: "cap", draftReply: null, transient: true })
      .mockResolvedValueOnce({ category: "investor", confidence: 0.9, rationale: "vc", draftReply: "x" });
    const deps: SweepDeps = {
      probe: async () => ({ ok: true }),
      readInbox: async () => [investorEarly, investorLate],
      classify,
      enrich: async () => null,
      notifyHighConfidence: vi.fn(),
    };
    await runSweep(db, deps);
    // Watermark must NOT have moved past the transient row at 10:00:00Z.
    const wm = db.getInboxWatermark();
    expect(wm).not.toBeNull();
    if (wm) expect(wm < "2026-05-01T10:00:00Z").toBe(true);
    db.close();
  });

  it("B-2: thrown classify becomes a non-real, transient quarantine — not a pending lead", async () => {
    const db = openLeadsDb(dbPath);
    const classify = vi.fn().mockRejectedValue(new Error("bedrock import failed"));
    const deps: SweepDeps = {
      probe: async () => ({ ok: true }),
      readInbox: async () => [sampleInvestor],
      classify,
      enrich: async () => null,
      notifyHighConfidence: vi.fn(),
    };
    const r = await runSweep(db, deps);
    expect(r.ok).toBe(true);
    // No leads inserted — message is quarantined, not promoted.
    expect(db.listLeads({ action: "pending" }).length).toBe(0);
    // Watermark must NOT advance past a transient row.
    const wm = db.getInboxWatermark();
    if (wm) expect(wm < sampleInvestor.receivedAt).toBe(true);
    db.close();
  });

  it("does not pass malformed saved watermarks to the reader", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-05T00:00:00Z"));
    const db = openLeadsDb(dbPath);
    db.setInboxWatermark("0000-05-01T18:31:11Z");
    const readInbox = vi.fn().mockResolvedValue([]);
    const deps: SweepDeps = {
      probe: async () => ({ ok: true }),
      readInbox,
      classify: vi.fn(),
      enrich: async () => null,
      notifyHighConfidence: vi.fn(),
    };
    try {
      const r = await runSweep(db, deps);
      expect(r.ok).toBe(true);
      expect(readInbox).toHaveBeenCalledWith("2026-04-28T00:00:00.000Z");
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });
});
