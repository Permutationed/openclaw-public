/**
 * BUG_AUDIT regression tests for leads/draft-pusher.ts.
 * Covers: #024 — atomic claim before Outlook draft creation.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsDb } from "../db";
import { pushPendingDraftsToOutlook } from "../draft-pusher";
import type { LeadRow } from "../types";
import type { saveDraftViaOutlook as RealSaveDraft } from "@/lib/channels/email";
import type { DraftEligibility } from "../draft-eligibility";

function makeTempDb() {
  const dir = mkdtempSync(join(tmpdir(), "draft-bug-"));
  return openLeadsDb(join(dir, "leads.sqlite"));
}

function makeLead(overrides: Partial<LeadRow> = {}): LeadRow {
  return {
    id: overrides.id ?? "lead-x",
    outlookMessageId: overrides.outlookMessageId ?? "omsg-x",
    outlookThreadId: null,
    receivedAt: new Date("2026-05-04T10:00:00Z").toISOString(),
    fromName: "X",
    fromEmail: "x@y.com",
    fromDomain: "y.com",
    toEmails: ["me@x.com"],
    subject: "Re: hi",
    bodyText: "...",
    category: "biotech",
    confidence: 0.9,
    rationale: "ok",
    draftReply: "hello",
    enrichmentJson: null,
    action: "pending",
    actedAt: null,
    sentMessageId: null,
    targetInbox: "me@x.com",
    createdAt: new Date().toISOString(),
    outlookDraftId: null,
    outlookDraftedAt: null,
    ...overrides,
  };
}

async function eligible(leads: LeadRow[]): Promise<Map<string, DraftEligibility>> {
  return new Map(leads.map((lead) => [lead.id, { ok: true }]));
}

describe("BUG_AUDIT #024 — concurrent pushers can't both create drafts for the same lead", () => {
  it("two parallel pushPendingDraftsToOutlook calls only call saveDraft once per lead", async () => {
    const db = makeTempDb();
    db.insertLead(makeLead());
    let saveCount = 0;
    let i = 0;
    let resolve1!: () => void;
    const inflight = new Promise<void>((r) => (resolve1 = r));
    const fakeSave: typeof RealSaveDraft = async () => {
      saveCount += 1;
      // Hold the first call so the second pusher races.
      if (saveCount === 1) {
        await inflight;
      }
      i += 1;
      return { ok: true, messageId: `out-${i}` };
    };
    const p1 = pushPendingDraftsToOutlook(db, {
      saveDraft: fakeSave,
      checkEligibility: eligible,
    });
    // Yield, then start a second pusher; the second should observe
    // that the row was already claimed and skip it.
    await new Promise((r) => setTimeout(r, 10));
    const p2 = pushPendingDraftsToOutlook(db, {
      saveDraft: fakeSave,
      checkEligibility: eligible,
    });
    resolve1();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(saveCount).toBe(1);
    // Exactly one of the two pushers wins the claim and reports
    // pushed=1; the other reports pushed=0.
    const totalPushed = r1.pushed + r2.pushed;
    expect(totalPushed).toBe(1);
  });

  it("when saveDraft fails, the claim is released so the next sweep retries", async () => {
    const db = makeTempDb();
    db.insertLead(makeLead());
    const fakeSave: typeof RealSaveDraft = async () => ({
      ok: false,
      error: "outlook fail",
    });
    const r1 = await pushPendingDraftsToOutlook(db, {
      saveDraft: fakeSave,
      checkEligibility: eligible,
    });
    expect(r1.failed).toBe(1);

    // The row should still be present in the awaiting-draft queue.
    const queue = db.listLeadsAwaitingOutlookDraft();
    expect(queue.length).toBe(1);
    expect(queue[0].outlookDraftId).toBeNull();

    // Second sweep with a healthy save: row is pushed.
    let messageId = "ok-id";
    const goodSave: typeof RealSaveDraft = async () => ({
      ok: true,
      messageId,
    });
    const r2 = await pushPendingDraftsToOutlook(db, {
      saveDraft: goodSave,
      checkEligibility: eligible,
    });
    expect(r2.pushed).toBe(1);
    const refreshed = db.getLeadById("lead-x");
    expect(refreshed?.outlookDraftId).toBe("ok-id");
  });
});
