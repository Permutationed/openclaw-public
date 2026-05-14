/**
 * BUG_AUDIT regression tests for email/reply-matcher.ts.
 * Covers: #027 (advance to maxProcessedMs, not wall clock) and
 *         #107 (validate persisted lastSweepIso).
 */
import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

import { runReplyMatcher, type ReplyMatcherDeps } from "../reply-matcher";
import type { InboxMessage } from "@/lib/leads/types";

function tmpRoot(): string {
  return join(tmpdir(), `openclaw-replymatch-bug-${randomBytes(6).toString("hex")}`);
}

async function rmrf(p: string): Promise<void> {
  try {
    await fs.rm(p, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function makeMsg(receivedAt: string): InboxMessage {
  return {
    outlookMessageId: `m-${randomBytes(4).toString("hex")}`,
    outlookThreadId: null,
    receivedAt,
    fromName: "X",
    fromEmail: "x@y.com",
    toEmails: ["me@x.com"],
    subject: "Re: hi",
    bodyText: "...",
    targetInbox: "me@x.com",
  };
}

let stateRoot: string;
let statePath: string;

beforeEach(async () => {
  stateRoot = tmpRoot();
  await fs.mkdir(stateRoot, { recursive: true });
  statePath = join(stateRoot, "state.json");
});
afterEach(async () => {
  await rmrf(stateRoot);
});

describe("BUG_AUDIT #027 — watermark advances to max processed receivedAt, not now()", () => {
  test("watermark after a successful run equals the latest message receivedAt", async () => {
    const m1 = makeMsg("2026-05-04T10:00:00.000Z");
    const m2 = makeMsg("2026-05-04T11:30:00.000Z");
    const deps: ReplyMatcherDeps = {
      now: () => new Date("2026-05-04T12:00:00.000Z"),
      statePath,
      readInbox: mock(async () => [m1, m2]),
      matchReplyToCampaign: mock(async () => null),
    };
    await runReplyMatcher(deps);
    const persisted = JSON.parse(await fs.readFile(statePath, "utf8")) as {
      lastSweepIso?: string;
    };
    // Pre-fix this would have been 12:00:00 (now). Post-fix it's the
    // max processed receivedAt = 11:30:00.
    expect(persisted.lastSweepIso).toBe(m2.receivedAt);
  });

  test("hitting the inbox limit clamps to the highest processed message", async () => {
    // Fabricate exactly READ_INBOX_LIMIT (200) messages.
    const msgs: InboxMessage[] = [];
    for (let i = 0; i < 200; i += 1) {
      const min = String(i % 60).padStart(2, "0");
      const hr = String(10 + Math.floor(i / 60)).padStart(2, "0");
      msgs.push(makeMsg(`2026-05-04T${hr}:${min}:00.000Z`));
    }
    const deps: ReplyMatcherDeps = {
      now: () => new Date("2026-05-04T20:00:00.000Z"),
      statePath,
      readInbox: mock(async () => msgs),
      matchReplyToCampaign: mock(async () => null),
    };
    await runReplyMatcher(deps);
    const persisted = JSON.parse(await fs.readFile(statePath, "utf8")) as {
      lastSweepIso?: string;
    };
    expect(persisted.lastSweepIso).toBe(msgs[msgs.length - 1].receivedAt);
  });
});

describe("BUG_AUDIT #107 — invalid persisted lastSweepIso is discarded", () => {
  test("garbage state file falls back to default 30-min lookback", async () => {
    await fs.writeFile(
      statePath,
      JSON.stringify({ lastSweepIso: "not-an-iso" }),
      "utf8",
    );
    let observedSinceIso: string | undefined;
    const fixedNow = new Date("2026-05-04T12:00:00.000Z");
    const expectedDefault = new Date(
      fixedNow.getTime() - 30 * 60_000,
    ).toISOString();
    const deps: ReplyMatcherDeps = {
      now: () => fixedNow,
      statePath,
      readInbox: mock(async (opts) => {
        observedSinceIso = opts.sinceIso;
        return [];
      }),
      matchReplyToCampaign: mock(async () => null),
    };
    await runReplyMatcher(deps);
    expect(observedSinceIso).toBe(expectedDefault);
  });

  test("year-out-of-range string is also rejected", async () => {
    await fs.writeFile(
      statePath,
      JSON.stringify({ lastSweepIso: "0001-01-01T00:00:00.000Z" }),
      "utf8",
    );
    let observedSinceIso: string | undefined;
    const fixedNow = new Date("2026-05-04T12:00:00.000Z");
    const deps: ReplyMatcherDeps = {
      now: () => fixedNow,
      statePath,
      readInbox: mock(async (opts) => {
        observedSinceIso = opts.sinceIso;
        return [];
      }),
      matchReplyToCampaign: mock(async () => null),
    };
    await runReplyMatcher(deps);
    expect(observedSinceIso).not.toBe("0001-01-01T00:00:00.000Z");
    expect(observedSinceIso?.slice(0, 4)).toBe("2026");
  });

  test("a valid iso string is honored", async () => {
    await fs.writeFile(
      statePath,
      JSON.stringify({ lastSweepIso: "2026-05-04T11:00:00.000Z" }),
      "utf8",
    );
    let observedSinceIso: string | undefined;
    const deps: ReplyMatcherDeps = {
      now: () => new Date("2026-05-04T12:00:00.000Z"),
      statePath,
      readInbox: mock(async (opts) => {
        observedSinceIso = opts.sinceIso;
        return [];
      }),
      matchReplyToCampaign: mock(async () => null),
    };
    await runReplyMatcher(deps);
    expect(observedSinceIso).toBe("2026-05-04T11:00:00.000Z");
  });
});
