import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openLeadsDb } from "../db";
import { parseInboxJson } from "../inbox-reader";
import { runSweep } from "../sweep";
import type { LeadRow, InboxMessage } from "../types";
import type { ClassifierResult } from "../classifier";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "leads-multi-"));
  dbPath = join(dir, "leads.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("target_inbox migration", () => {
  test("schema-fresh DB has target_inbox column", () => {
    const db = openLeadsDb(dbPath);
    const cols = (db as unknown as { db: Database.Database }).db
      .prepare("PRAGMA table_info(leads)")
      .all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain("target_inbox");
    db.close();
  });

  test("migration adds target_inbox to a pre-existing leads table without it", () => {
    // Simulate a DB created BEFORE the migration: create the leads table by
    // hand without target_inbox.
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE leads (
        id TEXT PRIMARY KEY,
        outlook_message_id TEXT UNIQUE NOT NULL,
        outlook_thread_id TEXT,
        received_at TEXT NOT NULL,
        from_name TEXT NOT NULL,
        from_email TEXT NOT NULL,
        from_domain TEXT NOT NULL,
        to_emails TEXT NOT NULL,
        subject TEXT NOT NULL,
        body_text TEXT NOT NULL,
        category TEXT NOT NULL,
        confidence REAL NOT NULL,
        rationale TEXT NOT NULL,
        draft_reply TEXT,
        enrichment_json TEXT,
        action TEXT NOT NULL DEFAULT 'pending',
        acted_at TEXT,
        sent_message_id TEXT,
        created_at TEXT NOT NULL
      );
    `);
    // Insert a legacy row.
    raw.prepare(
      `INSERT INTO leads (id, outlook_message_id, outlook_thread_id, received_at, from_name, from_email, from_domain, to_emails, subject, body_text, category, confidence, rationale, draft_reply, enrichment_json, action, acted_at, sent_message_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      "old_1", "ol-old", null, "2026-04-01T00:00:00Z", "Old", "old@x.com", "x.com",
      "[]", "subj", "body", "investor", 0.9, "rat", null, null, "pending", null, null,
      "2026-04-01T00:00:00Z",
    );
    raw.close();

    const db = openLeadsDb(dbPath);
    const cols = (db as unknown as { db: Database.Database }).db
      .prepare("PRAGMA table_info(leads)")
      .all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain("target_inbox");
    const legacy = db.getLeadById("old_1");
    expect(legacy?.targetInbox).toBe("");
    db.close();
  });

  test("re-running openLeadsDb is a no-op", () => {
    openLeadsDb(dbPath).close();
    openLeadsDb(dbPath).close();
    const db = openLeadsDb(dbPath);
    const cols = (db as unknown as { db: Database.Database }).db
      .prepare("PRAGMA table_info(leads)")
      .all() as Array<{ name: string }>;
    expect(cols.filter((c) => c.name === "target_inbox").length).toBe(1);
    db.close();
  });

  test("insertLead persists targetInbox round-trip", () => {
    const db = openLeadsDb(dbPath);
    const lead: LeadRow = {
      id: "lead_x",
      outlookMessageId: "ol-x",
      outlookThreadId: null,
      receivedAt: "2026-05-01T12:00:00Z",
      fromName: "X",
      fromEmail: "x@example.com",
      fromDomain: "example.com",
      toEmails: ["owner@astraea.example"],
      subject: "hi",
      bodyText: "hello",
      category: "investor",
      confidence: 0.9,
      rationale: "r",
      draftReply: null,
      enrichmentJson: null,
      action: "pending",
      actedAt: null,
      sentMessageId: null,
      targetInbox: "owner@astraea.example",
      createdAt: "2026-05-01T12:00:00Z",
    };
    db.insertLead(lead);
    const read = db.getLeadById("lead_x");
    expect(read?.targetInbox).toBe("owner@astraea.example");
    db.close();
  });
});

describe("parseInboxJson — targetInbox tagging", () => {
  test("each parsed message carries the targetInbox the AppleScript reader emitted", () => {
    const stdout = JSON.stringify([
      {
        id: "ol-1",
        threadId: null,
        receivedAt: "2026-05-01T12:00:00Z",
        fromName: "A",
        fromEmail: "a@x.com",
        toEmails: ["owner@astraea.example"],
        subject: "s",
        bodyText: "b",
        targetInbox: "JOSH29@STANFORD.EDU",
      },
      {
        id: "ol-2",
        threadId: null,
        receivedAt: "2026-05-01T12:01:00Z",
        fromName: "B",
        fromEmail: "b@y.com",
        toEmails: ["owner@astraea.example"],
        subject: "s2",
        bodyText: "b2",
        targetInbox: "owner@astraea.example",
      },
    ]);
    const msgs = parseInboxJson(stdout);
    expect(msgs).toHaveLength(2);
    expect(msgs[0].targetInbox).toBe("owner@astraea.example"); // lowercased
    expect(msgs[1].targetInbox).toBe("owner@astraea.example");
  });

  test("missing targetInbox falls back to empty string (legacy path)", () => {
    const stdout = JSON.stringify([
      {
        id: "ol-3",
        threadId: null,
        receivedAt: "2026-05-01T12:00:00Z",
        fromName: "C",
        fromEmail: "c@z.com",
        toEmails: [],
        subject: "s3",
        bodyText: "b3",
      },
    ]);
    const msgs = parseInboxJson(stdout);
    expect(msgs[0].targetInbox).toBe("");
  });
});

describe("runSweep — propagates targetInbox onto the lead row", () => {
  test("two messages from two inboxes get tagged with their respective accounts", async () => {
    const db = openLeadsDb(dbPath);
    const messages: InboxMessage[] = [
      {
        outlookMessageId: "m1",
        outlookThreadId: null,
        receivedAt: "2026-05-01T12:00:00Z",
        fromName: "Alice",
        fromEmail: "alice@partner.com",
        toEmails: ["owner@astraea.example"],
        subject: "intro",
        bodyText: "let's chat about Astraea",
        targetInbox: "owner@astraea.example",
      },
      {
        outlookMessageId: "m2",
        outlookThreadId: null,
        receivedAt: "2026-05-01T12:05:00Z",
        fromName: "Bob",
        fromEmail: "bob@biotech.com",
        toEmails: ["owner@astraea.example"],
        subject: "demo",
        bodyText: "interested in your platform",
        targetInbox: "owner@astraea.example",
      },
    ];
    const classify = async (
      _db: typeof db,
      msg: InboxMessage,
    ): Promise<ClassifierResult> => ({
      category: msg.subject.includes("intro") ? "investor" : "biotech",
      confidence: 0.9,
      rationale: "test",
      draftReply: "thanks!",
    });
    const result = await runSweep(db, {
      probe: async () => ({ ok: true }),
      readInbox: async () => messages,
      classify,
      enrich: async () => null,
      notifyHighConfidence: async () => undefined,
    });
    expect(result.ok).toBe(true);
    expect(result.newLeads).toBe(2);

    const stored = db.listLeads({});
    const byMsg = new Map(stored.map((l) => [l.outlookMessageId, l]));
    expect(byMsg.get("m1")?.targetInbox).toBe("owner@astraea.example");
    expect(byMsg.get("m2")?.targetInbox).toBe("owner@astraea.example");
    db.close();
  });
});
