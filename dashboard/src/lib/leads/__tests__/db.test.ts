import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsDb } from "../db";
import type { LeadRow } from "../types";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "leads-db-"));
  dbPath = join(dir, "leads.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("openLeadsDb migrations", () => {
  test("creates leads, mute_list, cost_ledger, inbox_watermark, inbox_watermark_per_inbox, alumni_contacts tables on first open", () => {
    const db = openLeadsDb(dbPath);
    const tables = db.listTables();
    expect(tables.sort()).toEqual([
      "alumni_contacts",
      "cost_ledger",
      "inbox_watermark",
      "inbox_watermark_per_inbox",
      "leads",
      "mute_list",
    ]);
    db.close();
  });

  test("is idempotent — second open is a no-op", () => {
    const db1 = openLeadsDb(dbPath);
    db1.close();
    const db2 = openLeadsDb(dbPath);
    expect(db2.listTables().length).toBe(6);
    db2.close();
  });

  test("inserts and reads a lead", () => {
    const db = openLeadsDb(dbPath);
    const lead: LeadRow = {
      id: "lead_001",
      outlookMessageId: "ol-1",
      outlookThreadId: "thr-1",
      receivedAt: "2026-05-01T12:00:00.000Z",
      fromName: "Test",
      fromEmail: "t@example.com",
      fromDomain: "example.com",
      toEmails: ["owner@astraea.example"],
      subject: "hello",
      bodyText: "hi",
      category: "investor",
      confidence: 0.9,
      rationale: "looks investor-y",
      draftReply: "thanks",
      enrichmentJson: null,
      action: "pending",
      actedAt: null,
      sentMessageId: null,
      createdAt: "2026-05-01T12:00:00.000Z",
    };
    db.insertLead(lead);
    const read = db.getLeadById("lead_001");
    expect(read?.fromEmail).toBe("t@example.com");
    expect(read?.toEmails).toEqual(["owner@astraea.example"]);
    db.close();
  });

  test("addMute / matchesMute work for sender, domain, regex", () => {
    const db = openLeadsDb(dbPath);
    db.addMute({ pattern: "newsletter@em.efollett.com", patternType: "sender" });
    db.addMute({ pattern: "svc4all.stanford.edu", patternType: "domain" });
    db.addMute({ pattern: "^do-not-reply", patternType: "regex" });
    expect(db.matchesMute({ fromEmail: "newsletter@em.efollett.com", fromDomain: "em.efollett.com" })).toBe(true);
    expect(db.matchesMute({ fromEmail: "person@svc4all.stanford.edu", fromDomain: "svc4all.stanford.edu" })).toBe(true);
    expect(db.matchesMute({ fromEmail: "do-not-reply@vendor.com", fromDomain: "vendor.com" })).toBe(true);
    expect(db.matchesMute({ fromEmail: "real@gmail.com", fromDomain: "gmail.com" })).toBe(false);
    db.close();
  });

  test("inbox_watermark roundtrip", () => {
    const db = openLeadsDb(dbPath);
    expect(db.getInboxWatermark()).toBeNull();
    db.setInboxWatermark("2026-05-01T12:00:00.000Z");
    expect(db.getInboxWatermark()).toBe("2026-05-01T12:00:00.000Z");
    db.close();
  });

  test("updateLeadAction overwrites stale sentMessageId on a fresh send", () => {
    // Explicit dynamic SET (not COALESCE) so a passed sentMessageId always wins over the stored value.
    const db = openLeadsDb(dbPath);
    const lead: LeadRow = {
      id: "lead_overwrite",
      outlookMessageId: "ol-overwrite",
      outlookThreadId: null,
      receivedAt: "2026-05-01T12:00:00.000Z",
      fromName: "Test",
      fromEmail: "t@example.com",
      fromDomain: "example.com",
      toEmails: ["owner@astraea.example"],
      subject: "hello",
      bodyText: "hi",
      category: "investor",
      confidence: 0.9,
      rationale: "x",
      draftReply: "thanks",
      enrichmentJson: null,
      action: "pending",
      actedAt: null,
      sentMessageId: "stale-id-from-failed-attempt",
      createdAt: "2026-05-01T12:00:00.000Z",
    };
    db.insertLead(lead);
    expect(db.getLeadById(lead.id)?.sentMessageId).toBe("stale-id-from-failed-attempt");
    db.updateLeadAction(lead.id, "sent", { sentMessageId: "fresh-id-after-success" });
    expect(db.getLeadById(lead.id)?.sentMessageId).toBe("fresh-id-after-success");
    // And: omitting sentMessageId leaves the existing value intact.
    db.updateLeadAction(lead.id, "sent");
    expect(db.getLeadById(lead.id)?.sentMessageId).toBe("fresh-id-after-success");
    db.close();
  });

  test("cost_ledger sum since computes correctly", () => {
    const db = openLeadsDb(dbPath);
    db.recordCost({ ts: "2026-05-01T01:00:00.000Z", modelId: "claude-haiku", inputTokens: 1000, outputTokens: 500, costUsd: 0.001, surface: "leads-classifier" });
    db.recordCost({ ts: "2026-05-01T02:00:00.000Z", modelId: "claude-haiku", inputTokens: 1000, outputTokens: 500, costUsd: 0.002, surface: "leads-classifier" });
    db.recordCost({ ts: "2026-04-30T01:00:00.000Z", modelId: "claude-haiku", inputTokens: 1000, outputTokens: 500, costUsd: 0.999, surface: "leads-classifier" });
    expect(db.sumCostSince("2026-05-01T00:00:00.000Z")).toBeCloseTo(0.003, 5);
    db.close();
  });

  test("mute cache: addMute busts the in-memory cache so new mutes apply immediately", () => {
    const db = openLeadsDb(dbPath);
    db.addMute({ pattern: "blocked@example.com", patternType: "sender" });
    expect(db.matchesMute({ fromEmail: "blocked@example.com", fromDomain: "example.com" })).toBe(true);
    // New mute mid-session — would hit a stale cache for up to 60s without invalidation.
    db.addMute({ pattern: "newer@example.com", patternType: "sender" });
    expect(db.matchesMute({ fromEmail: "newer@example.com", fromDomain: "example.com" })).toBe(true);
    db.close();
  });

  test("mute cache: removeMute busts the in-memory cache too", () => {
    const db = openLeadsDb(dbPath);
    db.addMute({ pattern: "block@example.com", patternType: "sender" });
    expect(db.matchesMute({ fromEmail: "block@example.com", fromDomain: "example.com" })).toBe(true);
    const muteId = db.listMutes()[0].id;
    db.removeMute(muteId);
    expect(db.matchesMute({ fromEmail: "block@example.com", fromDomain: "example.com" })).toBe(false);
    db.close();
  });

  test("mute cache perf: 1000 matchesMute calls × 5 regex mutes runs in <200ms", () => {
    const db = openLeadsDb(dbPath);
    for (let i = 0; i < 5; i++) {
      db.addMute({ pattern: `^pattern-${i}-`, patternType: "regex" });
    }
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      db.matchesMute({ fromEmail: `user-${i}@example.com`, fromDomain: "example.com" });
    }
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(200);
    db.close();
  });

  test("updateLeadAction permutations: each shape preserves only the columns the caller intended", () => {
    const db = openLeadsDb(dbPath);
    const lead: LeadRow = {
      id: "lead_prepared",
      outlookMessageId: "ol-prep",
      outlookThreadId: null,
      receivedAt: "2026-05-01T12:00:00.000Z",
      fromName: "Test",
      fromEmail: "p@example.com",
      fromDomain: "example.com",
      toEmails: ["owner@astraea.example"],
      subject: "hi",
      bodyText: "x",
      category: "investor",
      confidence: 0.9,
      rationale: "x",
      draftReply: "draft-1",
      enrichmentJson: null,
      action: "pending",
      actedAt: null,
      sentMessageId: "stale",
      createdAt: "2026-05-01T12:00:00.000Z",
    };
    db.insertLead(lead);
    // base (no extras) — leaves both columns
    db.updateLeadAction(lead.id, "discarded");
    let r = db.getLeadById(lead.id);
    expect(r?.sentMessageId).toBe("stale");
    expect(r?.draftReply).toBe("draft-1");
    expect(r?.action).toBe("discarded");
    // sentMessageId only — overwrites sent, leaves draft
    db.updateLeadAction(lead.id, "sent", { sentMessageId: "sent-2" });
    r = db.getLeadById(lead.id);
    expect(r?.sentMessageId).toBe("sent-2");
    expect(r?.draftReply).toBe("draft-1");
    // draftReply only — leaves sent, overwrites draft
    db.updateLeadAction(lead.id, "pending", { draftReply: "draft-2" });
    r = db.getLeadById(lead.id);
    expect(r?.sentMessageId).toBe("sent-2");
    expect(r?.draftReply).toBe("draft-2");
    // both — overwrites both
    db.updateLeadAction(lead.id, "sent", { sentMessageId: "sent-3", draftReply: "draft-3" });
    r = db.getLeadById(lead.id);
    expect(r?.sentMessageId).toBe("sent-3");
    expect(r?.draftReply).toBe("draft-3");
    db.close();
  });

  // -----------------------------------------------------------------
  // B-1: public hasLeadInInbox replaces the old private-cast dedupe
  // -----------------------------------------------------------------
  test("B-1: hasLeadInInbox returns true only for the matching (target_inbox, outlook_message_id)", () => {
    const db = openLeadsDb(dbPath);
    const lead = (id: string, msgId: string, inbox: string): LeadRow => ({
      id,
      outlookMessageId: msgId,
      outlookThreadId: null,
      receivedAt: "2026-05-01T12:00:00.000Z",
      fromName: "x",
      fromEmail: "x@y.com",
      fromDomain: "y.com",
      toEmails: [],
      subject: "s",
      bodyText: "b",
      category: "investor",
      confidence: 0.9,
      rationale: "",
      draftReply: null,
      enrichmentJson: null,
      action: "pending",
      actedAt: null,
      sentMessageId: null,
      targetInbox: inbox,
      createdAt: "2026-05-01T12:00:00.000Z",
    });
    db.insertLead(lead("lead_a", "ol-shared", "a@x.com"));
    expect(db.hasLeadInInbox("ol-shared", "a@x.com")).toBe(true);
    // Same outlook id but a different account: no collision.
    expect(db.hasLeadInInbox("ol-shared", "b@y.com")).toBe(false);
    // Different message id: false.
    expect(db.hasLeadInInbox("ol-other", "a@x.com")).toBe(false);
    db.close();
  });

  // -----------------------------------------------------------------
  // B-4: stale `sending` claim recovery
  // -----------------------------------------------------------------
  test("B-4: recoverStaleSending reverts old sending rows to pending", () => {
    const db = openLeadsDb(dbPath);
    const baseLead = (id: string): LeadRow => ({
      id,
      outlookMessageId: id,
      outlookThreadId: null,
      receivedAt: "2026-05-01T12:00:00.000Z",
      fromName: "x",
      fromEmail: "x@y.com",
      fromDomain: "y.com",
      toEmails: [],
      subject: "s",
      bodyText: "b",
      category: "investor",
      confidence: 0.9,
      rationale: "",
      draftReply: null,
      enrichmentJson: null,
      action: "sending",
      actedAt: null,
      sentMessageId: null,
      createdAt: "2026-05-01T12:00:00.000Z",
    });
    db.insertLead(baseLead("stuck"));
    db.insertLead(baseLead("fresh"));
    // Backdate "stuck" to a long time ago; leave "fresh" with NULL acted_at
    // (NULL also counts as stale per the WHERE clause).
    // We simulate the stuck row by directly updating acted_at via the
    // public API: transition with extras to mark it as having a recent
    // claim, then manually push it back. Easiest: use raw db handle.
    const inner = (db as unknown as { db: { prepare(q: string): { run(...p: unknown[]): unknown } } }).db;
    inner
      .prepare("UPDATE leads SET acted_at = ? WHERE id = ?")
      .run("2024-01-01T00:00:00.000Z", "stuck");
    // Mark "fresh" with a very recent acted_at so it should NOT be recovered.
    inner
      .prepare("UPDATE leads SET acted_at = ? WHERE id = ?")
      .run(new Date().toISOString(), "fresh");

    const recovered = db.recoverStaleSending();
    expect(recovered).toBe(1);
    expect(db.getLeadById("stuck")?.action).toBe("pending");
    expect(db.getLeadById("fresh")?.action).toBe("sending");
    db.close();
  });
});
