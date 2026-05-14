import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeadsDb } from "../../leads/db";
import type { LeadRow, LeadCategory } from "../../leads/types";
import {
  getTopActions,
  pickUrgency,
  pickSuggestedAction,
  bucketCategory,
  scoreLead,
  type GetTopActionsDeps,
  type TodoAction,
} from "../todo";

// ---------------------------------------------------------------------------
// In-memory LeadsDb stub. The aggregator only calls listLeads + cost-ledger
// methods. better-sqlite3 doesn't load under bun:test so we duck-type.
// ---------------------------------------------------------------------------

interface DbCtx {
  db: LeadsDb;
  recorded: Array<{ surface: string; costUsd: number; modelId: string }>;
  daySum: () => number;
}

function makeDb(opts: {
  leads?: LeadRow[];
  initialDaySpend?: number;
} = {}): DbCtx {
  let daySum = opts.initialDaySpend ?? 0;
  const recorded: DbCtx["recorded"] = [];
  const allLeads = opts.leads ?? [];
  const fake = {
    listLeads: ({ action, limit }: { action?: LeadRow["action"]; limit?: number }) => {
      const filtered = action
        ? allLeads.filter((l) => l.action === action)
        : allLeads;
      const sorted = [...filtered].sort((a, b) =>
        a.receivedAt < b.receivedAt ? 1 : -1,
      );
      return sorted.slice(0, Math.max(1, Math.min(limit ?? 100, 500)));
    },
    // Aggregator computes "since" as start-of-local-day for the injected
    // FIXED_NOW; whether that ISO matches today's prefix depends on the
    // runner's TZ. For simplicity in tests we always report the running
    // sum — the aggregator only cares about whether it's >= cap.
    sumCostSince: (_sinceIso: string) => daySum,
    recordCost: (entry: {
      ts: string;
      modelId: string;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
      surface: string;
    }) => {
      daySum += entry.costUsd;
      recorded.push({
        surface: entry.surface,
        costUsd: entry.costUsd,
        modelId: entry.modelId,
      });
    },
  };
  return {
    db: fake as unknown as LeadsDb,
    recorded,
    daySum: () => daySum,
  };
}

// ---------------------------------------------------------------------------
// Lead factory
// ---------------------------------------------------------------------------

let leadIdCounter = 0;
function makeLead(over: Partial<LeadRow> = {}): LeadRow {
  leadIdCounter += 1;
  return {
    id: `lead-${leadIdCounter}`,
    outlookMessageId: `oml-${leadIdCounter}`,
    outlookThreadId: `thr-${leadIdCounter}`,
    receivedAt: "2026-05-04T10:00:00.000Z",
    fromName: "David Chen",
    fromEmail: "david@qad.com",
    fromDomain: "qad.com",
    toEmails: ["owner@astraea.example"],
    subject: "Re: Astraea x QAD",
    bodyText: "Hi Josh — happy to set up a call. What times work?",
    category: "customer-reply" as LeadCategory,
    confidence: 0.92,
    rationale: "QAD is an Astraea pilot customer.",
    draftReply: null,
    enrichmentJson: null,
    action: "pending",
    actedAt: null,
    sentMessageId: null,
    targetInbox: "owner@astraea.example",
    createdAt: "2026-05-04T10:00:00.000Z",
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Cache helpers
// ---------------------------------------------------------------------------

let tmpRoot: string;
let cachePath: string;

function freshCachePath(): string {
  return join(tmpRoot, "todo-cache.json");
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "todo-cache-test-"));
  cachePath = freshCachePath();
});

afterEach(() => {
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

const FIXED_NOW = new Date("2026-05-04T12:00:00.000Z");

function fakeInvoke(text: string) {
  return mock(async (_args: { modelId: string; prompt: string; maxTokens?: number }) => ({
    text,
    inputTokens: 200,
    outputTokens: 40,
  }));
}

function makeDeps(over: Partial<GetTopActionsDeps> = {}): GetTopActionsDeps {
  return {
    cachePath,
    now: () => FIXED_NOW,
    invoke: fakeInvoke("Reply asking for a 30-minute call this week."),
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Pure helper tests
// ---------------------------------------------------------------------------

describe("bucketCategory", () => {
  test("maps customer-reply, biotech, recruiter, school → customer", () => {
    expect(bucketCategory("customer-reply")).toBe("customer");
    expect(bucketCategory("biotech")).toBe("customer");
    expect(bucketCategory("recruiter")).toBe("customer");
    expect(bucketCategory("school")).toBe("customer");
  });
  test("maps investor, yc-peer → investor", () => {
    expect(bucketCategory("investor")).toBe("investor");
    expect(bucketCategory("yc-peer")).toBe("investor");
  });
  test("maps other-real, newsletter, system → noise", () => {
    expect(bucketCategory("other-real")).toBe("noise");
    expect(bucketCategory("newsletter")).toBe("noise");
    expect(bucketCategory("system")).toBe("noise");
  });
  test("maps spam → spam", () => {
    expect(bucketCategory("spam")).toBe("spam");
  });
});

describe("pickUrgency", () => {
  test("investor/customer + age < 4h → urgent", () => {
    expect(pickUrgency({ ageHours: 1, bucket: "customer" })).toBe("urgent");
    expect(pickUrgency({ ageHours: 3.9, bucket: "investor" })).toBe("urgent");
  });
  test("investor/customer 4–24h → today", () => {
    expect(pickUrgency({ ageHours: 4.1, bucket: "customer" })).toBe("today");
    expect(pickUrgency({ ageHours: 23, bucket: "investor" })).toBe("today");
  });
  test("noise < 4h → today", () => {
    expect(pickUrgency({ ageHours: 1, bucket: "noise" })).toBe("today");
  });
  test("any category 1–7 days → this-week", () => {
    expect(pickUrgency({ ageHours: 26, bucket: "customer" })).toBe("this-week");
    expect(pickUrgency({ ageHours: 100, bucket: "noise" })).toBe("this-week");
  });
  test("> 7 days → later", () => {
    expect(pickUrgency({ ageHours: 24 * 8, bucket: "customer" })).toBe("later");
  });
});

describe("pickSuggestedAction", () => {
  test("draft already exists → review-drafts", () => {
    const lead = makeLead({ draftReply: "Hi David, ..." });
    expect(pickSuggestedAction(lead)).toBe("review-drafts");
  });
  test("subject mentions schedule → send-times", () => {
    const lead = makeLead({
      draftReply: null,
      subject: "Can we schedule a quick call?",
      bodyText: "x",
    });
    expect(pickSuggestedAction(lead)).toBe("send-times");
  });
  test("body mentions meet → send-times", () => {
    const lead = makeLead({
      draftReply: null,
      subject: "Pricing",
      bodyText: "Want to meet next week?",
    });
    expect(pickSuggestedAction(lead)).toBe("send-times");
  });
  test("default investor/customer → draft-reply", () => {
    const lead = makeLead({
      draftReply: null,
      subject: "Pricing question",
      bodyText: "Curious about your pricing.",
    });
    expect(pickSuggestedAction(lead)).toBe("draft-reply");
  });
});

describe("scoreLead", () => {
  test("customer outranks investor at same age + confidence", () => {
    const now = FIXED_NOW;
    const customer = makeLead({
      category: "customer-reply",
      confidence: 0.9,
      receivedAt: "2026-05-04T11:00:00.000Z",
    });
    const investor = makeLead({
      category: "investor",
      confidence: 0.9,
      receivedAt: "2026-05-04T11:00:00.000Z",
    });
    expect(scoreLead(customer, now)).toBeGreaterThan(scoreLead(investor, now));
  });
  test("investor outranks noise at same age + confidence", () => {
    const now = FIXED_NOW;
    const investor = makeLead({
      category: "investor",
      confidence: 0.9,
      receivedAt: "2026-05-04T11:00:00.000Z",
    });
    const noise = makeLead({
      category: "newsletter",
      confidence: 0.9,
      receivedAt: "2026-05-04T11:00:00.000Z",
    });
    expect(scoreLead(investor, now)).toBeGreaterThan(scoreLead(noise, now));
  });
  test("recent outranks old at same category + confidence", () => {
    const now = FIXED_NOW;
    const recent = makeLead({
      category: "customer-reply",
      confidence: 0.9,
      receivedAt: "2026-05-04T11:00:00.000Z",
    });
    const old = makeLead({
      category: "customer-reply",
      confidence: 0.9,
      receivedAt: "2026-05-01T11:00:00.000Z",
    });
    expect(scoreLead(recent, now)).toBeGreaterThan(scoreLead(old, now));
  });
});

// ---------------------------------------------------------------------------
// Aggregator behaviour
// ---------------------------------------------------------------------------

describe("getTopActions", () => {
  beforeEach(() => {
    leadIdCounter = 0;
  });

  test("filters out leads with confidence < 0.85", async () => {
    const leads = [
      makeLead({ id: "high", confidence: 0.9 }),
      makeLead({ id: "low", confidence: 0.7 }),
      makeLead({ id: "borderline", confidence: 0.85 }), // boundary inclusive
    ];
    const ctx = makeDb({ leads });
    const out = await getTopActions(4, { ...makeDeps(), db: ctx.db });
    const ids = out.map((a) => a.id);
    expect(ids).toContain("high");
    expect(ids).toContain("borderline");
    expect(ids).not.toContain("low");
  });

  test("filters out non-pending leads (sent/discarded)", async () => {
    const leads = [
      makeLead({ id: "pending-one", action: "pending", confidence: 0.9 }),
      makeLead({ id: "sent-one", action: "sent", confidence: 0.95 }),
      makeLead({ id: "discarded-one", action: "discarded", confidence: 0.95 }),
    ];
    const ctx = makeDb({ leads });
    const out = await getTopActions(4, { ...makeDeps(), db: ctx.db });
    const ids = out.map((a) => a.id);
    expect(ids).toEqual(["pending-one"]);
  });

  test("sorts customer > investor > noise (same age + confidence)", async () => {
    const ts = "2026-05-04T11:00:00.000Z";
    const leads = [
      makeLead({
        id: "noise",
        category: "newsletter",
        confidence: 0.9,
        receivedAt: ts,
      }),
      makeLead({
        id: "investor",
        category: "investor",
        confidence: 0.9,
        receivedAt: ts,
      }),
      makeLead({
        id: "customer",
        category: "customer-reply",
        confidence: 0.9,
        receivedAt: ts,
      }),
    ];
    const ctx = makeDb({ leads });
    const out = await getTopActions(4, { ...makeDeps(), db: ctx.db });
    expect(out.map((a) => a.id)).toEqual(["customer", "investor", "noise"]);
  });

  test("urgency tier derived correctly per category + age", async () => {
    const leads = [
      makeLead({
        id: "fresh-investor",
        category: "investor",
        confidence: 0.9,
        receivedAt: "2026-05-04T10:00:00.000Z", // 2h old
      }),
      makeLead({
        id: "day-old-customer",
        category: "customer-reply",
        confidence: 0.9,
        receivedAt: "2026-05-04T03:00:00.000Z", // 9h old
      }),
      makeLead({
        id: "stale-customer",
        category: "customer-reply",
        confidence: 0.9,
        receivedAt: "2026-05-01T11:00:00.000Z", // ~3 days
      }),
    ];
    const ctx = makeDb({ leads });
    const out = await getTopActions(10, { ...makeDeps(), db: ctx.db });
    const byId = Object.fromEntries(out.map((a) => [a.id, a]));
    expect(byId["fresh-investor"].urgency).toBe("urgent");
    expect(byId["day-old-customer"].urgency).toBe("today");
    expect(byId["stale-customer"].urgency).toBe("this-week");
  });

  test("suggestedAction picks draft-reply / review-drafts / send-times", async () => {
    const leads = [
      makeLead({
        id: "needs-draft",
        confidence: 0.9,
        draftReply: null,
        subject: "Pricing follow-up",
        bodyText: "Quick question about pricing.",
      }),
      makeLead({
        id: "has-draft",
        confidence: 0.9,
        draftReply: "Hi David, ...",
      }),
      makeLead({
        id: "schedule",
        confidence: 0.9,
        draftReply: null,
        subject: "Can we schedule a call?",
        bodyText: "Find a time that works.",
      }),
    ];
    const ctx = makeDb({ leads });
    const out = await getTopActions(10, { ...makeDeps(), db: ctx.db });
    const byId = Object.fromEntries(out.map((a) => [a.id, a]));
    expect(byId["needs-draft"].suggestedAction).toBe("draft-reply");
    expect(byId["has-draft"].suggestedAction).toBe("review-drafts");
    expect(byId["schedule"].suggestedAction).toBe("send-times");
  });

  test("ranks are 1, 2, 3... in order", async () => {
    const leads = Array.from({ length: 6 }, (_, i) =>
      makeLead({
        id: `l-${i}`,
        confidence: 0.95,
        category: "customer-reply",
        receivedAt: new Date(Date.parse("2026-05-04T11:00:00Z") - i * 60_000).toISOString(),
      }),
    );
    const ctx = makeDb({ leads });
    const out = await getTopActions(4, { ...makeDeps(), db: ctx.db });
    expect(out.length).toBe(4);
    expect(out.map((a) => a.rank)).toEqual([1, 2, 3, 4]);
  });

  test("limit clamp: capped to 10", async () => {
    const leads = Array.from({ length: 30 }, (_, i) =>
      makeLead({
        id: `l-${i}`,
        confidence: 0.95,
        category: "customer-reply",
        receivedAt: new Date(Date.parse("2026-05-04T11:00:00Z") - i * 60_000).toISOString(),
      }),
    );
    const ctx = makeDb({ leads });
    const out = await getTopActions(50, { ...makeDeps(), db: ctx.db });
    expect(out.length).toBeLessThanOrEqual(10);
  });

  test("title format: 'Reply to {fromName} ({domain}) — {summary}'", async () => {
    const leads = [
      makeLead({
        id: "x",
        confidence: 0.95,
        fromName: "David Chen",
        fromDomain: "qad.com",
        category: "customer-reply",
      }),
    ];
    const ctx = makeDb({ leads });
    const invoke = fakeInvoke("Recap and pricing follow-up. Reply with concrete numbers and propose a call.");
    const out = await getTopActions(4, { ...makeDeps({ invoke }), db: ctx.db });
    expect(out[0].title.startsWith("Reply to David Chen (qad.com) —")).toBe(true);
  });

  test("title falls back to fromEmail when fromName is empty", async () => {
    const leads = [
      makeLead({
        id: "x",
        confidence: 0.95,
        fromName: "",
        fromEmail: "anon@example.com",
        fromDomain: "example.com",
      }),
    ];
    const ctx = makeDb({ leads });
    const out = await getTopActions(4, { ...makeDeps(), db: ctx.db });
    expect(out[0].title.startsWith("Reply to anon@example.com")).toBe(true);
  });

  test("AI brief: invokes Bedrock once per uncached lead", async () => {
    const leads = [
      makeLead({ id: "a", confidence: 0.9 }),
      makeLead({ id: "b", confidence: 0.9 }),
      makeLead({ id: "c", confidence: 0.9 }),
    ];
    const ctx = makeDb({ leads });
    const invoke = fakeInvoke("Brief A");
    await getTopActions(4, { ...makeDeps({ invoke }), db: ctx.db });
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  test("Cache: second call within 1h reuses cached briefs (no Bedrock invocation)", async () => {
    const leads = [
      makeLead({ id: "a", confidence: 0.9 }),
      makeLead({ id: "b", confidence: 0.9 }),
    ];
    const ctx = makeDb({ leads });
    const invoke1 = fakeInvoke("First brief");
    await getTopActions(4, { ...makeDeps({ invoke: invoke1 }), db: ctx.db });
    expect(invoke1).toHaveBeenCalledTimes(2);

    // Second call: 30 minutes later
    const laterNow = new Date(FIXED_NOW.getTime() + 30 * 60_000);
    const invoke2 = fakeInvoke("Should not be called");
    await getTopActions(4, {
      ...makeDeps({ invoke: invoke2 }),
      now: () => laterNow,
      db: ctx.db,
    });
    expect(invoke2).toHaveBeenCalledTimes(0);
  });

  test("Cache expiry: entries > 1h are not used", async () => {
    const leads = [makeLead({ id: "a", confidence: 0.9 })];
    const ctx = makeDb({ leads });
    const invoke1 = fakeInvoke("First brief");
    await getTopActions(4, { ...makeDeps({ invoke: invoke1 }), db: ctx.db });
    expect(invoke1).toHaveBeenCalledTimes(1);

    // 2 hours later
    const laterNow = new Date(FIXED_NOW.getTime() + 2 * 60 * 60_000);
    const invoke2 = fakeInvoke("Second brief");
    await getTopActions(4, {
      ...makeDeps({ invoke: invoke2 }),
      now: () => laterNow,
      db: ctx.db,
    });
    expect(invoke2).toHaveBeenCalledTimes(1);
  });

  test("Bedrock failure: falls back to deterministic brief, doesn't throw", async () => {
    const leads = [
      makeLead({
        id: "a",
        confidence: 0.95,
        fromName: "Jane Doe",
        subject: "Astraea pilot expansion",
      }),
    ];
    const ctx = makeDb({ leads });
    const invoke = mock(async () => {
      throw new Error("bedrock unavailable");
    });
    const out = await getTopActions(4, { ...makeDeps({ invoke }), db: ctx.db });
    expect(out.length).toBe(1);
    expect(out[0].reasoning).toContain("Astraea pilot expansion");
    expect(out[0].title.startsWith("Reply to Jane Doe")).toBe(true);
  });

  // Note (2026-05-07): The Bedrock-era "B-5" cap-throttling test and the
  // sibling "DailyCapExceeded: aggregator returns rows with fallback
  // briefs" test were removed. The aggregator no longer gates on
  // dailyCapExceeded() because the brief generator routes to Lambda Qwen
  // (hourly-billed, not per-token) — so there's no per-call spend to
  // cap. The "Bedrock failure: falls back to deterministic brief" test
  // above still covers the per-row fallback path, which is the
  // behavior that actually matters for users.
  test("Qwen down for every row: aggregator returns rows with deterministic fallback", async () => {
    const leads = [
      makeLead({ id: "a", confidence: 0.9, fromName: "Alice", subject: "Hi A" }),
      makeLead({ id: "b", confidence: 0.9, fromName: "Bob", subject: "Hi B" }),
    ];
    const ctx = makeDb({ leads });
    const invoke = mock(async () => {
      throw new Error("qwen unavailable");
    });
    const out = await getTopActions(4, { ...makeDeps({ invoke }), db: ctx.db });
    expect(out.length).toBe(2);
    // Each lead still gets a row with non-empty reasoning from the
    // deterministic fallback.
    for (const a of out) {
      expect(a.reasoning.length).toBeGreaterThan(0);
    }
    // Each lead was attempted once — no cap-based skipping.
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  test("Cache file is written with correct shape", async () => {
    const leads = [makeLead({ id: "lead-x", confidence: 0.9 })];
    const ctx = makeDb({ leads });
    await getTopActions(4, { ...makeDeps(), db: ctx.db });
    expect(existsSync(cachePath)).toBe(true);
    const raw = JSON.parse(readFileSync(cachePath, "utf8"));
    expect(raw.version).toBe(1);
    expect(raw.entries["lead-x"]).toBeTruthy();
    expect(typeof raw.entries["lead-x"].brief).toBe("string");
    expect(typeof raw.entries["lead-x"].savedAt).toBe("string");
  });

  test("Pre-existing cache entry with matching id is honored", async () => {
    const leads = [makeLead({ id: "cached-id", confidence: 0.9 })];
    mkdirSync(tmpRoot, { recursive: true });
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 1,
        entries: {
          "cached-id": {
            savedAt: FIXED_NOW.toISOString(),
            brief: "Cached brief lorem ipsum.",
          },
        },
      }),
    );
    const ctx = makeDb({ leads });
    const invoke = fakeInvoke("Should not be called");
    const out = await getTopActions(4, { ...makeDeps({ invoke }), db: ctx.db });
    expect(invoke).toHaveBeenCalledTimes(0);
    expect(out[0].reasoning).toBe("Cached brief lorem ipsum.");
  });

  test("Returns shape with all TodoAction fields", async () => {
    const leads = [
      makeLead({
        id: "shape",
        confidence: 0.92,
        fromName: "Tester",
        fromEmail: "tester@example.com",
        fromDomain: "example.com",
        category: "customer-reply",
        outlookThreadId: "THR-1",
        targetInbox: "owner@astraea.example",
        toEmails: ["owner@astraea.example"],
      }),
    ];
    const ctx = makeDb({ leads });
    const out = await getTopActions(4, { ...makeDeps(), db: ctx.db });
    const a: TodoAction = out[0];
    expect(a.id).toBe("shape");
    expect(a.rank).toBe(1);
    expect(typeof a.title).toBe("string");
    expect(typeof a.reasoning).toBe("string");
    expect(a.fromAccount).toBe("owner@astraea.example");
    expect(a.toEmail).toBe("tester@example.com");
    expect(a.toName).toBe("Tester");
    expect(a.category).toBe("customer");
    expect(a.confidencePct).toBe(92);
    expect(["urgent", "today", "this-week", "later"]).toContain(a.urgency);
    expect(["draft-reply", "send-times", "review-drafts"]).toContain(a.suggestedAction);
    expect(a.threadId).toBe("THR-1");
  });
});
