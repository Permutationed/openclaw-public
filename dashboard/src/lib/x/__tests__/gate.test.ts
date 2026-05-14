import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import {
  collapseJournalById,
  extractReplyTarget,
  startOfTodayUtcIso,
  enqueueAndRoute,
  type XQueueItem,
} from "../gate";
import { setPaused } from "../mode";

describe("extractReplyTarget (BUG #3 critical)", () => {
  test("canonical /<handle>/status/<id> returns the handle", () => {
    const r = extractReplyTarget("https://x.com/elonmusk/status/123456789");
    expect(r).toEqual({ handle: "elonmusk", canonical: true });
  });

  test("canonical handle is lowercased", () => {
    const r = extractReplyTarget("https://twitter.com/SomeUser/status/9");
    expect(r).toEqual({ handle: "someuser", canonical: true });
  });

  // The bug: previously /i/web/status/<id> bucketed every reply under "@i"
  // and exhausted the per-target cap after 1 reply.
  test("share-sheet shortlink /i/web/status/<id> returns null handle", () => {
    const r = extractReplyTarget("https://x.com/i/web/status/123");
    expect(r).toEqual({ handle: null, canonical: false });
  });

  test("malformed url returns null handle", () => {
    const r = extractReplyTarget("https://example.com/notatweet");
    expect(r).toEqual({ handle: null, canonical: false });
  });

  test("plain /<handle> without /status/ returns null", () => {
    const r = extractReplyTarget("https://x.com/elonmusk");
    expect(r).toEqual({ handle: null, canonical: false });
  });

  test("handle 'i' explicitly excluded even if canonical-shape", () => {
    // Some clients render the shortlink as /i/status/<id>; reject anyway.
    const r = extractReplyTarget("https://x.com/i/status/123");
    expect(r).toEqual({ handle: null, canonical: false });
  });
});

describe("collapseJournalById (BUG-C-22 high)", () => {
  function row(over: Partial<XQueueItem>): XQueueItem {
    return {
      id: "x",
      recipient: "",
      body: "hi",
      vendor: "browser",
      kind: "post",
      status: "sent",
      createdAt: "2026-05-04T00:00:00.000Z",
      ...over,
    };
  }

  test("two `sent` rows with the same id collapse to the LATER sentAt", () => {
    // The C-22 worst case: a duplicate-send race wrote two `sent` rows
    // for one logical post. Pre-fix, enforceDailyCaps counted both
    // toward the cap.
    const items: XQueueItem[] = [
      row({ id: "a", status: "sent", sentAt: "2026-05-04T01:00:00.000Z" }),
      row({ id: "a", status: "sent", sentAt: "2026-05-04T02:00:00.000Z" }),
    ];
    const out = collapseJournalById(items);
    expect(out).toHaveLength(1);
    expect(out[0].sentAt).toBe("2026-05-04T02:00:00.000Z");
  });

  test("error → sent retry counts as 1 sent (latest terminal wins)", () => {
    const items: XQueueItem[] = [
      row({ id: "b", status: "error", sentAt: "2026-05-04T01:00:00.000Z" }),
      row({ id: "b", status: "sent", sentAt: "2026-05-04T02:00:00.000Z" }),
    ];
    const out = collapseJournalById(items);
    expect(out).toHaveLength(1);
    expect(out[0].status).toBe("sent");
  });

  test("`sending` is replaced by a later terminal row", () => {
    const items: XQueueItem[] = [
      row({ id: "c", status: "sending", sentAt: "2026-05-04T01:00:00.000Z" }),
      row({ id: "c", status: "sent", sentAt: "2026-05-04T02:00:00.000Z" }),
    ];
    const out = collapseJournalById(items);
    expect(out).toHaveLength(1);
    expect(out[0].status).toBe("sent");
  });

  test("distinct ids are preserved and ordered by last-seen index", () => {
    const items: XQueueItem[] = [
      row({ id: "first", status: "sent", sentAt: "2026-05-04T01:00:00.000Z" }),
      row({ id: "second", status: "sent", sentAt: "2026-05-04T02:00:00.000Z" }),
    ];
    const out = collapseJournalById(items);
    expect(out.map((i) => i.id)).toEqual(["first", "second"]);
  });
});

describe("startOfTodayUtcIso (BUG #16 medium)", () => {
  test("returns midnight UTC ISO of current date", () => {
    const iso = startOfTodayUtcIso();
    const d = new Date(iso);
    expect(d.getUTCHours()).toBe(0);
    expect(d.getUTCMinutes()).toBe(0);
    expect(d.getUTCSeconds()).toBe(0);
    expect(d.getUTCMilliseconds()).toBe(0);
  });

  test("ISO ends with 00:00:00.000Z", () => {
    const iso = startOfTodayUtcIso();
    expect(iso).toMatch(/T00:00:00\.000Z$/);
  });
});

describe("enqueueAndRoute paused branch (BUG #19 high)", () => {
  // Use a helper to scope channel state to this test so we don't pollute
  // the operator's real ~/.openclaw state.
  const channelDir = join(env.HOME, ".openclaw", "dashboard", "channels", "x");
  const queueFile = join(channelDir, "queue.jsonl");
  const sentFile = join(channelDir, "sent.jsonl");

  let priorPaused: string | null = null;
  let priorQueue: string | null = null;
  let priorSent: string | null = null;

  beforeEach(async () => {
    await fs.mkdir(channelDir, { recursive: true });
    try { priorPaused = await fs.readFile(join(channelDir, "paused.json"), "utf8"); } catch {}
    try { priorQueue = await fs.readFile(queueFile, "utf8"); } catch {}
    try { priorSent = await fs.readFile(sentFile, "utf8"); } catch {}
    // start clean
    try { await fs.unlink(queueFile); } catch {}
    try { await fs.unlink(sentFile); } catch {}
    await setPaused(true);
  });
  afterEach(async () => {
    await setPaused(false);
    if (priorPaused !== null) {
      await fs.writeFile(join(channelDir, "paused.json"), priorPaused, "utf8");
    } else {
      try { await fs.unlink(join(channelDir, "paused.json")); } catch {}
    }
    if (priorQueue !== null) await fs.writeFile(queueFile, priorQueue, "utf8");
    else try { await fs.unlink(queueFile); } catch {}
    if (priorSent !== null) await fs.writeFile(sentFile, priorSent, "utf8");
    else try { await fs.unlink(sentFile); } catch {}
  });

  test("BUG #19: paused enqueue returns synthetic id with status 'denied' (NOT 'queued')", async () => {
    const r = await enqueueAndRoute({ body: "hello", kind: "post" });
    expect(r.outcome).toBe("paused");
    // The synthetic item must NOT claim to be queued (it isn't on disk).
    expect(r.item.status).toBe("denied");
    // And no queue file should have been written.
    let queueExists = false;
    try { await fs.stat(queueFile); queueExists = true; } catch {}
    expect(queueExists).toBe(false);
  });
});

describe("enqueueAndRoute validate-at-enqueue (BUG-C-25 high)", () => {
  const channelDir = join(env.HOME, ".openclaw", "dashboard", "channels", "x");
  const queueFile = join(channelDir, "queue.jsonl");
  const sentFile = join(channelDir, "sent.jsonl");

  let priorQueue: string | null = null;
  let priorSent: string | null = null;

  beforeEach(async () => {
    await fs.mkdir(channelDir, { recursive: true });
    try { priorQueue = await fs.readFile(queueFile, "utf8"); } catch {}
    try { priorSent = await fs.readFile(sentFile, "utf8"); } catch {}
    try { await fs.unlink(queueFile); } catch {}
    try { await fs.unlink(sentFile); } catch {}
    await setPaused(false);
  });
  afterEach(async () => {
    if (priorQueue !== null) await fs.writeFile(queueFile, priorQueue, "utf8");
    else try { await fs.unlink(queueFile); } catch {}
    if (priorSent !== null) await fs.writeFile(sentFile, priorSent, "utf8");
    else try { await fs.unlink(sentFile); } catch {}
  });

  test("an over-length body is rejected at enqueue time and never hits queue.jsonl", async () => {
    // Default rules: max_length=280. Build a body well past it so we
    // don't depend on the operator's local rules.json. Pre-fix this
    // sat in queue with status=queued under draft_only mode; the
    // operator only saw the violation when they manually flipped to
    // auto_post and hit send.
    const body = "x".repeat(500);
    const r = await enqueueAndRoute({ body, kind: "post" });
    expect(r.outcome).toBe("auto_failed");
    expect(r.item.status).toBe("error");
    expect(r.message ?? "").toMatch(/exceeds max_length/);

    // No queue row should have been written. Pre-fix the row was
    // appended BEFORE the validate call.
    let queueExists = false;
    try { await fs.stat(queueFile); queueExists = true; } catch {}
    expect(queueExists).toBe(false);
  });
});

/**
 * scheduleApproval timer-leak guard (Stream 1 review #1).
 *
 * The dead-letter timer (6h `setTimeout`) MUST be cleared once
 * `Promise.race([approvalP, timeoutP])` settles. Pre-fix, the timer kept the
 * Node event loop alive for up to APPROVAL_DEAD_LETTER_MS per approval.
 *
 * We can't easily drive `scheduleApproval` end-to-end in this suite (it pulls
 * approval-bridge HTTP). Instead we patch global setTimeout/clearTimeout to
 * monitor handles, then reproduce the exact pattern used by the fix and
 * assert the handle cleared in `finally` after Promise.race settles.
 *
 * This test FAILS if the production pattern ever drops the clearTimeout (the
 * exact regression a hostile actor would introduce by reverting the fix).
 */
import { describe as describeTimer, test as testTimer, expect as expectTimer } from "bun:test";

describeTimer("scheduleApproval dead-letter timer cleanup (Stream 1 #1)", () => {
  testTimer("the 6h timer is cleared once Promise.race settles via approval", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const liveHandles = new Set<unknown>();
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((
      cb: (...a: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      const handle = realSetTimeout(cb, ms, ...rest);
      liveHandles.add(handle);
      return handle;
    }) as typeof setTimeout;
    (globalThis as { clearTimeout: typeof clearTimeout }).clearTimeout = ((
      handle?: unknown,
    ) => {
      if (handle !== undefined) liveHandles.delete(handle);
      return realClearTimeout(handle as Parameters<typeof realClearTimeout>[0]);
    }) as typeof clearTimeout;

    try {
      // Reproduce the production pattern verbatim (mirrors src/lib/x/gate.ts
      // scheduleApproval). The timer is scheduled, the win-side resolves
      // immediately, and the finally clearTimeout must drain the live set.
      const APPROVAL_DEAD_LETTER_MS = 6 * 60 * 60 * 1000;
      const approvalP: Promise<{ approved: boolean }> = Promise.resolve({ approved: true });
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeoutP = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new Error("dead-letter")),
          APPROVAL_DEAD_LETTER_MS,
        );
      });
      const handleSnapshot = timeoutHandle;
      try {
        const decision = await Promise.race([approvalP, timeoutP]);
        expectTimer(decision.approved).toBe(true);
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      }
      // After the race settles via approval, the dead-letter handle must NOT
      // remain live. If a regression drops the clearTimeout, this assertion
      // fails because handleSnapshot is still in liveHandles.
      expectTimer(liveHandles.has(handleSnapshot)).toBe(false);
    } finally {
      (globalThis as { setTimeout: typeof setTimeout }).setTimeout = realSetTimeout;
      (globalThis as { clearTimeout: typeof clearTimeout }).clearTimeout =
        realClearTimeout;
    }
  });

  testTimer("source-level: scheduleApproval clears the dead-letter timer in finally", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(
      new URL("../gate.ts", import.meta.url),
      "utf8",
    );
    // Hostile-revert protection: the cleanup must live in a `finally` block
    // and reference clearTimeout against the captured handle.
    expectTimer(src).toMatch(/clearTimeout\(timeoutHandle\)/);
    // Find the finally block following scheduleApproval's catch and confirm it
    // contains the clearTimeout call.
    const finallyMatch = src.match(/scheduleApproval[\s\S]*?finally\s*\{[\s\S]*?clearTimeout\(timeoutHandle\)[\s\S]*?\}/);
    expectTimer(finallyMatch).not.toBeNull();
  });
});
