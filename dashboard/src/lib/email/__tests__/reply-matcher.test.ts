import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

import { runReplyMatcher, type ReplyMatcherDeps } from "../reply-matcher";
import type { InboxMessage } from "@/lib/leads/types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpRoot(): string {
  return join(tmpdir(), `openclaw-reply-matcher-${randomBytes(6).toString("hex")}`);
}

async function rmrf(p: string): Promise<void> {
  try {
    await fs.rm(p, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function makeInboxMessage(overrides: Partial<InboxMessage> = {}): InboxMessage {
  return {
    outlookMessageId: overrides.outlookMessageId ?? `msg-${randomBytes(4).toString("hex")}`,
    outlookThreadId: overrides.outlookThreadId ?? null,
    receivedAt: overrides.receivedAt ?? "2026-05-04T11:30:00.000Z",
    fromName: overrides.fromName ?? "Jane Doe",
    fromEmail: overrides.fromEmail ?? "jane@acme.com",
    toEmails: overrides.toEmails ?? ["owner@astraea.example"],
    subject: overrides.subject ?? "Re: hello",
    bodyText: overrides.bodyText ?? "thanks!",
    targetInbox: overrides.targetInbox ?? "owner@astraea.example",
  };
}

describe("runReplyMatcher", () => {
  let stateRoot: string;
  let statePath: string;

  beforeEach(async () => {
    stateRoot = tmpRoot();
    await fs.mkdir(stateRoot, { recursive: true });
    statePath = join(stateRoot, "reply-matcher-state.json");
  });

  afterEach(async () => {
    await rmrf(stateRoot);
  });

  test("first run with no state file defaults sinceIso to now - 30 minutes", async () => {
    const fixedNow = new Date("2026-05-04T12:00:00.000Z");
    const expectedSince = new Date(fixedNow.getTime() - 30 * 60_000).toISOString();
    const readInbox = mock(async (_opts: { sinceIso?: string; limit?: number; timeoutMs?: number }) => [] as InboxMessage[]);
    const matchReplyToCampaign = mock(async () => null);

    const result = await runReplyMatcher({
      readInbox,
      matchReplyToCampaign,
      now: () => fixedNow,
      statePath,
    } satisfies ReplyMatcherDeps);

    expect(readInbox).toHaveBeenCalledTimes(1);
    const call = readInbox.mock.calls[0]![0]!;
    expect(call.sinceIso).toBe(expectedSince);
    expect(call.limit).toBe(200);
    expect(call.timeoutMs).toBe(60_000);
    expect(result).toEqual({ scanned: 0, matched: 0, campaignsTouched: [] });
  });

  test("uses persisted lastSweepIso on subsequent runs", async () => {
    const persistedSince = "2026-05-04T11:45:00.000Z";
    await fs.writeFile(
      statePath,
      JSON.stringify({ lastSweepIso: persistedSince }, null, 2),
      "utf8",
    );

    const fixedNow = new Date("2026-05-04T12:00:00.000Z");
    const readInbox = mock(async () => [] as InboxMessage[]);
    const matchReplyToCampaign = mock(async () => null);

    await runReplyMatcher({
      readInbox,
      matchReplyToCampaign,
      now: () => fixedNow,
      statePath,
    });

    expect((readInbox.mock.calls as unknown as Array<[{sinceIso: string}]>)[0]![0]!.sinceIso).toBe(persistedSince);
  });

  test("0 messages → 0 matches and persists new state", async () => {
    const fixedNow = new Date("2026-05-04T12:00:00.000Z");
    const readInbox = mock(async () => [] as InboxMessage[]);
    const matchReplyToCampaign = mock(async () => null);

    const result = await runReplyMatcher({
      readInbox,
      matchReplyToCampaign,
      now: () => fixedNow,
      statePath,
    });

    expect(result.scanned).toBe(0);
    expect(result.matched).toBe(0);
    expect(result.campaignsTouched).toEqual([]);

    // BUG_AUDIT #027 (P1): no messages were processed, so the watermark
    // stays at sinceIso (the default 30-min lookback) rather than
    // jumping to now(). The next sweep covers the same window so no
    // late-arriving replies are skipped.
    const persisted = JSON.parse(await fs.readFile(statePath, "utf8")) as {
      lastSweepIso: string;
    };
    const expectedSince = new Date(
      fixedNow.getTime() - 30 * 60_000,
    ).toISOString();
    expect(persisted.lastSweepIso).toBe(expectedSince);
  });

  test("mixed match outcomes produce correct counts and unique campaignsTouched", async () => {
    const fixedNow = new Date("2026-05-04T12:00:00.000Z");
    const messages: InboxMessage[] = [
      makeInboxMessage({ fromEmail: "alice@acme.com", subject: "Re: hello", outlookThreadId: "t1" }),
      makeInboxMessage({ fromEmail: "bob@beta.io", subject: "Re: hello", outlookThreadId: "t2" }),
      makeInboxMessage({ fromEmail: "carol@gamma.io", subject: "Re: hello", outlookThreadId: "t3" }),
      makeInboxMessage({ fromEmail: "dave@delta.io", subject: "Re: hello", outlookThreadId: "t4" }),
    ];
    const readInbox = mock(async () => messages);
    const matchReplyToCampaign = mock(
      async (opts: { fromEmail: string }): Promise<{ slug: string; matchedBy: "header" | "subject+email" } | null> => {
        if (opts.fromEmail === "alice@acme.com") return { slug: "acme-launch", matchedBy: "subject+email" };
        if (opts.fromEmail === "bob@beta.io") return { slug: "beta-outreach", matchedBy: "subject+email" };
        if (opts.fromEmail === "carol@gamma.io") return { slug: "acme-launch", matchedBy: "subject+email" };
        return null;
      },
    );

    const result = await runReplyMatcher({
      readInbox,
      matchReplyToCampaign,
      now: () => fixedNow,
      statePath,
    });

    expect(result.scanned).toBe(4);
    expect(result.matched).toBe(3);
    expect(result.campaignsTouched.slice().sort()).toEqual(["acme-launch", "beta-outreach"]);
    expect(matchReplyToCampaign).toHaveBeenCalledTimes(4);
  });

  test("falls back to outlookMessageId when threadId is null", async () => {
    const fixedNow = new Date("2026-05-04T12:00:00.000Z");
    const msg = makeInboxMessage({
      outlookMessageId: "msg-XYZ",
      outlookThreadId: null,
      fromEmail: "alice@acme.com",
    });
    const readInbox = mock(async () => [msg]);
    const matchReplyToCampaign = mock(async () => null);

    await runReplyMatcher({
      readInbox,
      matchReplyToCampaign,
      now: () => fixedNow,
      statePath,
    });

    const call = (matchReplyToCampaign.mock.calls as unknown[][])[0]![0]! as {
      fromEmail: string;
      subject: string;
      threadId: string;
      receivedAt: string;
    };
    expect(call.threadId).toBe("msg-XYZ");
    expect(call.fromEmail).toBe("alice@acme.com");
  });

  test("readInbox throws → returns zero counts without propagating", async () => {
    const fixedNow = new Date("2026-05-04T12:00:00.000Z");
    const readInbox = mock(async () => {
      throw new Error("Outlook is not running");
    });
    const matchReplyToCampaign = mock(async () => null);

    const result = await runReplyMatcher({
      readInbox,
      matchReplyToCampaign,
      now: () => fixedNow,
      statePath,
    });

    expect(result).toEqual({ scanned: 0, matched: 0, campaignsTouched: [] });
    expect(matchReplyToCampaign).not.toHaveBeenCalled();
  });

  test("after a successful run, state file's lastSweepIso advances to max processed receivedAt", async () => {
    // BUG_AUDIT #027 (P1): the watermark used to advance to now(),
    // skipping any reply that arrived between the inbox read and the
    // state write. Now it caps at the highest receivedAt actually
    // inspected — the next sweep replays from there (appendReply is
    // idempotent so no duplicates).
    const fixedNow = new Date("2026-05-04T12:34:56.000Z");
    const msg = makeInboxMessage();
    const readInbox = mock(async () => [msg]);
    const matchReplyToCampaign = mock(async () => null);

    await runReplyMatcher({
      readInbox,
      matchReplyToCampaign,
      now: () => fixedNow,
      statePath,
    });

    const persisted = JSON.parse(await fs.readFile(statePath, "utf8")) as {
      lastSweepIso: string;
    };
    expect(persisted.lastSweepIso).toBe(msg.receivedAt);
  });

  test("C#5: hitting the inbox limit clamps the watermark to maxProcessedAt (does NOT advance to now)", async () => {
    const fixedNow = new Date("2026-05-04T12:00:00.000Z");
    const limit = 200;
    // Fabricate exactly `limit` messages with strictly increasing receivedAt
    const msgs: InboxMessage[] = Array.from({ length: limit }, (_, i) => {
      const t = new Date(Date.UTC(2026, 4, 4, 11, 0, i)).toISOString();
      return makeInboxMessage({
        receivedAt: t,
        outlookThreadId: `t${i}`,
        outlookMessageId: `m${i}`,
      });
    });
    const expectedMax = msgs[limit - 1]!.receivedAt;
    const readInbox = mock(async () => msgs);
    const matchReplyToCampaign = mock(async () => null);

    await runReplyMatcher({
      readInbox,
      matchReplyToCampaign,
      now: () => fixedNow,
      statePath,
    });

    const persisted = JSON.parse(await fs.readFile(statePath, "utf8")) as {
      lastSweepIso: string;
    };
    expect(persisted.lastSweepIso).toBe(expectedMax);
    // crucially, NOT fixedNow.toISOString()
    expect(persisted.lastSweepIso).not.toBe(fixedNow.toISOString());
  });

  test("C#6: per-message error clamps watermark to one ms before the failed receivedAt", async () => {
    const fixedNow = new Date("2026-05-04T12:00:00.000Z");
    const goodA = makeInboxMessage({
      receivedAt: "2026-05-04T11:00:00.000Z",
      outlookThreadId: "tA",
      fromEmail: "a@a.com",
    });
    const failingMsg = makeInboxMessage({
      receivedAt: "2026-05-04T11:30:00.000Z",
      outlookThreadId: "tFail",
      fromEmail: "fail@x.com",
    });
    const goodB = makeInboxMessage({
      receivedAt: "2026-05-04T11:45:00.000Z",
      outlookThreadId: "tB",
      fromEmail: "b@b.com",
    });
    const readInbox = mock(async () => [goodA, failingMsg, goodB]);
    const matchReplyToCampaign = mock(
      async (opts: { fromEmail: string }) => {
        if (opts.fromEmail === "fail@x.com") {
          throw new Error("simulated per-message failure");
        }
        return null;
      },
    );

    await runReplyMatcher({
      readInbox,
      matchReplyToCampaign,
      now: () => fixedNow,
      statePath,
    });

    const persisted = JSON.parse(await fs.readFile(statePath, "utf8")) as {
      lastSweepIso: string;
    };
    const failedMs = Date.parse(failingMsg.receivedAt);
    expect(Date.parse(persisted.lastSweepIso)).toBe(failedMs - 1);
  });

  test("state file is written atomically (no leftover .tmp files)", async () => {
    const fixedNow = new Date("2026-05-04T12:00:00.000Z");
    const readInbox = mock(async () => [] as InboxMessage[]);
    const matchReplyToCampaign = mock(async () => null);

    await runReplyMatcher({
      readInbox,
      matchReplyToCampaign,
      now: () => fixedNow,
      statePath,
    });

    const entries = await fs.readdir(stateRoot);
    // Only the state file itself should remain.
    expect(entries).toContain("reply-matcher-state.json");
    expect(entries.filter((e) => e.endsWith(".tmp"))).toEqual([]);
  });
});
