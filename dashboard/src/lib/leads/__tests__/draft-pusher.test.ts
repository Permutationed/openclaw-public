import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { openLeadsDb } from "../db";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pushPendingDraftsToOutlook } from "../draft-pusher";
import type { LeadRow } from "../types";
import type { saveDraftViaOutlook as RealSaveDraft } from "@/lib/channels/email";

function makeTempDb() {
  const dir = mkdtempSync(join(tmpdir(), "draft-pusher-"));
  return openLeadsDb(join(dir, "leads.sqlite"));
}

function makeLead(overrides: Partial<LeadRow> = {}): LeadRow {
  return {
    id: overrides.id ?? "lead_test_1",
    outlookMessageId: "msg-1",
    outlookThreadId: null,
    receivedAt: new Date("2026-05-07T10:00:00Z").toISOString(),
    fromName: "Sarah Lin",
    fromEmail: "slin@stanford.edu",
    fromDomain: "stanford.edu",
    toEmails: ["owner@astraea.example"],
    subject: "Re: clinical trials data",
    bodyText: "Thanks for following up — let's set a time.",
    category: "school",
    confidence: 0.85,
    rationale: "professor at .edu asking for a meeting",
    draftReply: "Hi Prof. Lin, thanks for the fast reply. — the operator",
    enrichmentJson: null,
    action: "pending",
    actedAt: null,
    sentMessageId: null,
    targetInbox: "owner@astraea.example",
    createdAt: new Date().toISOString(),
    outlookDraftId: null,
    outlookDraftedAt: null,
    ...overrides,
  };
}

async function allowAll(leads: LeadRow[]) {
  return new Map(leads.map((lead) => [lead.id, { ok: true }]));
}

describe("pushPendingDraftsToOutlook", () => {
  it("pushes a queued draft and stores the resulting outlook_draft_id", async () => {
    const db = makeTempDb();
    db.insertLead(makeLead());

    const calls: Array<{ to: string[]; subject: string; body: string; fromAccount?: string }> = [];
    const fakeSave: typeof RealSaveDraft = async (input) => {
      calls.push({
        to: input.to,
        subject: input.subject,
        body: input.body,
        fromAccount: input.fromAccount,
      });
      return { ok: true, messageId: "outlook-draft-abc" };
    };

    const result = await pushPendingDraftsToOutlook(db, {
      saveDraft: fakeSave,
      audit: () => {},
      checkEligibility: allowAll,
    });

    expect(result.attempted).toBe(1);
    expect(result.pushed).toBe(1);
    expect(result.failed).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].to).toEqual(["slin@stanford.edu"]);
    expect(calls[0].subject).toBe("Re: clinical trials data");
    expect(calls[0].fromAccount).toBe("owner@astraea.example");

    const stored = db.getLeadById("lead_test_1");
    expect(stored?.outlookDraftId).toBe("outlook-draft-abc");
    expect(stored?.outlookDraftedAt).toBeTruthy();

    db.close();
  });

  it("is idempotent — already-pushed leads are skipped", async () => {
    const db = makeTempDb();
    db.insertLead(makeLead());
    db.setLeadOutlookDraft("lead_test_1", "outlook-draft-existing");

    const fakeSave: typeof RealSaveDraft = async () => {
      throw new Error("must not be called");
    };
    const result = await pushPendingDraftsToOutlook(db, {
      saveDraft: fakeSave,
      audit: () => {},
      checkEligibility: allowAll,
    });
    expect(result.attempted).toBe(0);
    db.close();
  });

  it("strips stacked Re: prefixes when building reply subject", async () => {
    const db = makeTempDb();
    db.insertLead(
      makeLead({
        id: "lead_test_2",
        outlookMessageId: "msg-2",
        subject: "RE: Re:  Re: original subject",
      }),
    );

    let observedSubject = "";
    const fakeSave: typeof RealSaveDraft = async (input) => {
      observedSubject = input.subject;
      return { ok: true, messageId: "x" };
    };
    await pushPendingDraftsToOutlook(db, {
      saveDraft: fakeSave,
      audit: () => {},
      checkEligibility: allowAll,
    });

    expect(observedSubject).toBe("Re: original subject");
    db.close();
  });

  it("records failure but does not abort the batch on per-row error", async () => {
    const db = makeTempDb();
    db.insertLead(makeLead({ id: "lead_a", outlookMessageId: "a", fromEmail: "a@example.com" }));
    db.insertLead(makeLead({ id: "lead_b", outlookMessageId: "b", fromEmail: "b@example.com" }));

    let count = 0;
    const fakeSave: typeof RealSaveDraft = async () => {
      count++;
      if (count === 1) return { ok: false, error: "outlook unhappy" };
      return { ok: true, messageId: "draft-b" };
    };

    const result = await pushPendingDraftsToOutlook(db, {
      saveDraft: fakeSave,
      audit: () => {},
      checkEligibility: allowAll,
    });
    expect(result.attempted).toBe(2);
    expect(result.pushed).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.errors[0].error).toBe("outlook unhappy");

    db.close();
  });

  it("skips rows with empty/whitespace draft_reply", async () => {
    const db = makeTempDb();
    // Insert directly bypassing the listLeadsAwaitingOutlookDraft filter
    // would be cleaner, but the filter is exactly what we want to verify
    // — listLeadsAwaitingOutlookDraft requires non-empty trimmed
    // draft_reply, so the queue will be empty before the pusher runs.
    db.insertLead(makeLead({ draftReply: "   " }));
    const fakeSave: typeof RealSaveDraft = async () => {
      throw new Error("must not be called");
    };
    const result = await pushPendingDraftsToOutlook(db, {
      saveDraft: fakeSave,
      audit: () => {},
      checkEligibility: allowAll,
    });
    expect(result.attempted).toBe(0);
    db.close();
  });

  it("filters a push to the requested Outlook account", async () => {
    const db = makeTempDb();
    db.insertLead(makeLead({ id: "josh", outlookMessageId: "josh-msg", targetInbox: "owner@astraea.example" }));
    db.insertLead(makeLead({ id: "sanmay", outlookMessageId: "sanmay-msg", targetInbox: "cofounder@astraea.example" }));

    const calls: Array<{ fromAccount?: string }> = [];
    const fakeSave: typeof RealSaveDraft = async (input) => {
      calls.push({ fromAccount: input.fromAccount });
      return { ok: true, messageId: `draft-${calls.length}` };
    };

    const result = await pushPendingDraftsToOutlook(db, {
      targetInbox: "cofounder@astraea.example",
      saveDraft: fakeSave,
      audit: () => {},
      checkEligibility: allowAll,
    });

    expect(result.attempted).toBe(1);
    expect(result.pushed).toBe(1);
    expect(calls).toEqual([{ fromAccount: "cofounder@astraea.example" }]);
    expect(db.getLeadById("josh")?.outlookDraftId).toBeNull();
    expect(db.getLeadById("sanmay")?.outlookDraftId).toBe("draft-1");
    db.close();
  });

  it("skips older queued replies in the same thread", async () => {
    const db = makeTempDb();
    db.insertLead(
      makeLead({
        id: "old",
        outlookMessageId: "old-msg",
        outlookThreadId: "thread-1",
        receivedAt: "2026-05-07T10:00:00Z",
      }),
    );
    db.insertLead(
      makeLead({
        id: "new",
        outlookMessageId: "new-msg",
        outlookThreadId: "thread-1",
        receivedAt: "2026-05-07T10:10:00Z",
      }),
    );

    const saved: string[] = [];
    const fakeSave: typeof RealSaveDraft = async (input) => {
      saved.push(input.subject);
      return { ok: true, messageId: "draft-new" };
    };

    const result = await pushPendingDraftsToOutlook(db, {
      saveDraft: fakeSave,
      audit: () => {},
      checkEligibility: allowAll,
    });

    expect(result.skipped).toBe(1);
    expect(result.skips[0].leadId).toBe("old");
    expect(result.attempted).toBe(1);
    expect(saved).toHaveLength(1);
    expect(db.getLeadById("old")?.outlookDraftId).toBeNull();
    expect(db.getLeadById("new")?.outlookDraftId).toBe("draft-new");
    db.close();
  });

  it("uses the newest queued row when the push limit clips an old thread backlog", async () => {
    const db = makeTempDb();
    db.insertLead(
      makeLead({
        id: "oldest",
        outlookMessageId: "oldest-msg",
        outlookThreadId: "thread-cap",
        receivedAt: "2026-05-07T09:00:00Z",
      }),
    );
    db.insertLead(
      makeLead({
        id: "newest",
        outlookMessageId: "newest-msg",
        outlookThreadId: "thread-cap",
        receivedAt: "2026-05-07T11:00:00Z",
      }),
    );

    const saved: string[] = [];
    const fakeSave: typeof RealSaveDraft = async (input) => {
      saved.push(input.body);
      return { ok: true, messageId: "draft-newest" };
    };

    const result = await pushPendingDraftsToOutlook(db, {
      limit: 1,
      saveDraft: fakeSave,
      audit: () => {},
      checkEligibility: allowAll,
    });

    expect(result.attempted).toBe(1);
    expect(result.pushed).toBe(1);
    expect(saved).toHaveLength(1);
    expect(db.getLeadById("oldest")?.outlookDraftId).toBeNull();
    expect(db.getLeadById("newest")?.outlookDraftId).toBe("draft-newest");
    db.close();
  });

  it("skips leads Outlook says were already answered", async () => {
    const db = makeTempDb();
    db.insertLead(makeLead());

    const fakeSave: typeof RealSaveDraft = async () => {
      throw new Error("must not be called");
    };
    const result = await pushPendingDraftsToOutlook(db, {
      saveDraft: fakeSave,
      audit: () => {},
      checkEligibility: async (leads) =>
        new Map(leads.map((lead) => [lead.id, { ok: false, reason: "already-replied" }])),
    });

    expect(result.attempted).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.skips[0]).toEqual({
      leadId: "lead_test_1",
      reason: "already-replied",
    });
    db.close();
  });
});
