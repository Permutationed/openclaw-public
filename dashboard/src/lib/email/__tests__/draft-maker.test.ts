import { test, expect, mock, describe, beforeEach, afterEach } from "bun:test";
import type { LeadsDb } from "../../leads/db";
import type { InboxMessage } from "../../leads/types";
import { CalendarNotConnectedError, type Slot } from "../calendar";
import {
  DraftAlreadyHandledError,
  makeDraft,
  type MakeDraftDeps,
  type DraftRequest,
} from "../draft-maker";

// ---------------------------------------------------------------------------
// In-memory LeadsDb double — same pattern as ai-draft.test.ts. better-sqlite3
// doesn't load under bun:test, so we duck-type just the methods cost-ledger
// touches.
// ---------------------------------------------------------------------------

function makeDb() {
  const today = new Date().toISOString().slice(0, 10);
  let daySum = 0;
  const recorded: Array<{ surface: string; costUsd: number; modelId: string }> =
    [];
  const fake = {
    sumCostSince: (sinceIso: string) =>
      sinceIso.startsWith(today) ? daySum : 0,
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
  return { db: fake as unknown as LeadsDb, recorded };
}

const ORIGINAL_HYPER_KEY = process.env.HYPER_API_KEY;

type InvokeArg = { modelId: string; prompt: string; maxTokens?: number };

function fakeInvoke(text: string) {
  return mock(async (_args: InvokeArg) => ({
    text,
    inputTokens: 100,
    outputTokens: 30,
  }));
}

function fakeAskHyper(answer: string) {
  return mock(async (_q: string) => answer);
}

interface FindFreeSlotsArg {
  durationMin: number;
  window: { startISO: string; endISO: string };
  tz: string;
}
function fakeFindFreeSlots(slots: Slot[]) {
  return mock(async (_a: FindFreeSlotsArg) => slots);
}

function fakeReadInbox(messages: InboxMessage[]) {
  return mock(async (_o?: { sinceIso?: string | null; limit?: number; timeoutMs?: number }) => messages);
}

function baseDeps(over: Partial<MakeDraftDeps> = {}): MakeDraftDeps {
  const ctx = makeDb();
  return {
    db: ctx.db,
    invoke: fakeInvoke("Drafted body"),
    askHyper: fakeAskHyper("Hyper grounding text"),
    findFreeSlots: fakeFindFreeSlots([]),
    readInbox: fakeReadInbox([]),
    ...over,
  };
}

describe("makeDraft", () => {
  beforeEach(() => {
    process.env.HYPER_API_KEY = "test-hyper-key";
  });
  afterEach(() => {
    if (ORIGINAL_HYPER_KEY === undefined) delete process.env.HYPER_API_KEY;
    else process.env.HYPER_API_KEY = ORIGINAL_HYPER_KEY;
  });

  test("plain prompt with hyper key → calls askHyper, no calendar/inbox, returns DraftResponse with hyper citation", async () => {
    const askHyper = fakeAskHyper("Acme is a Series B biotech in Boston");
    const findFreeSlots = fakeFindFreeSlots([]);
    const readInbox = fakeReadInbox([]);
    const invoke = fakeInvoke("Hi Jane — happy to chat next week.");

    const req: DraftRequest = {
      prompt: "Reply to Jane saying I'm happy to chat",
      recipientEmail: "jane@acme.com",
      recipientName: "Jane Doe",
      fromAccount: "owner@astraea.example",
    };
    const out = await makeDraft(req, baseDeps({ askHyper, findFreeSlots, readInbox, invoke }));

    expect(askHyper).toHaveBeenCalledTimes(1);
    expect(findFreeSlots).toHaveBeenCalledTimes(0);
    expect(readInbox).toHaveBeenCalledTimes(0);
    expect(invoke).toHaveBeenCalledTimes(1);

    expect(out.to).toBe("jane@acme.com");
    expect(out.fromAccount).toBe("owner@astraea.example");
    expect(out.body).toContain("Jane");
    expect(out.subject).toBeTruthy();
    expect(out.citations.find((c) => c.source === "hyper")).toBeTruthy();
    expect(out.citations.find((c) => c.source === "hyper")?.snippet).toContain(
      "Acme",
    );

    // Hyper context should make it into the prompt so Bedrock can use it.
    const promptArg = invoke.mock.calls[0]?.[0]?.prompt as string;
    expect(promptArg).toContain("Acme is a Series B biotech in Boston");
  });

  test("prompt mentioning 'schedule a time' → calls findFreeSlots and adds calendar slots to prompt + citation", async () => {
    const slots: Slot[] = [
      {
        startISO: "2026-05-06T17:00:00.000Z",
        endISO: "2026-05-06T17:30:00.000Z",
      },
      {
        startISO: "2026-05-07T20:00:00.000Z",
        endISO: "2026-05-07T20:30:00.000Z",
      },
    ];
    const findFreeSlots = fakeFindFreeSlots(slots);
    const invoke = fakeInvoke("How about Tuesday at 10am?");

    const req: DraftRequest = {
      prompt: "Let's schedule a time to chat next week",
      recipientEmail: "alex@beta.io",
    };
    const out = await makeDraft(
      req,
      baseDeps({ findFreeSlots, invoke }),
    );

    expect(findFreeSlots).toHaveBeenCalledTimes(1);
    const slotsArg = findFreeSlots.mock.calls[0]?.[0];
    expect(slotsArg?.durationMin).toBe(30);
    expect(slotsArg?.tz).toBeTruthy();

    const calCite = out.citations.find((c) => c.source === "calendar");
    expect(calCite).toBeTruthy();
    expect(calCite?.refKey).toBe("free-slots");
    expect(calCite?.snippet).toContain("2026-05-06");

    // Slots should appear in the prompt body so Claude can quote them.
    const promptArg = invoke.mock.calls[0]?.[0]?.prompt as string;
    expect(promptArg).toContain("2026-05-06");
  });

  test("prompt mentioning 'Scheduling' (case-insensitive, word-boundary) triggers calendar", async () => {
    const findFreeSlots = fakeFindFreeSlots([]);
    await makeDraft(
      { prompt: "Scheduling next week works for me", recipientEmail: "x@y.z" },
      baseDeps({ findFreeSlots }),
    );
    expect(findFreeSlots).toHaveBeenCalledTimes(1);
  });

  test("prompt without schedule keywords does not call findFreeSlots", async () => {
    const findFreeSlots = fakeFindFreeSlots([]);
    await makeDraft(
      { prompt: "Just saying thanks for the intro", recipientEmail: "x@y.z" },
      baseDeps({ findFreeSlots }),
    );
    expect(findFreeSlots).toHaveBeenCalledTimes(0);
  });

  test("threadId provided → calls readInbox, prepends thread to prompt, prefixes subject with Re:", async () => {
    const messages: InboxMessage[] = [
      {
        outlookMessageId: "msg-1",
        outlookThreadId: "thread-abc",
        receivedAt: "2026-05-01T10:00:00.000Z",
        fromName: "Jane Doe",
        fromEmail: "jane@acme.com",
        toEmails: ["owner@astraea.example"],
        subject: "Quick question on Astraea",
        bodyText: "Hi Josh, can we hop on a call?",
        targetInbox: "owner@astraea.example",
      },
    ];
    const readInbox = fakeReadInbox(messages);
    const invoke = fakeInvoke("Sure, happy to chat.");

    const req: DraftRequest = {
      prompt: "Yes, I can chat",
      threadId: "thread-abc",
    };
    const out = await makeDraft(req, baseDeps({ readInbox, invoke }));

    expect(readInbox).toHaveBeenCalledTimes(1);
    expect(out.subject).toMatch(/^Re: /);
    expect(out.subject).toContain("Quick question on Astraea");
    // recipientEmail not provided → derive from thread sender.
    expect(out.to).toBe("jane@acme.com");
    // fromAccount not provided → default to the inbox the email landed in.
    expect(out.fromAccount).toBe("owner@astraea.example");

    const promptArg = invoke.mock.calls[0]?.[0]?.prompt as string;
    expect(promptArg).toContain("can we hop on a call");
  });

  test("thread message id resolves to the latest inbound in that chain", async () => {
    const messages: InboxMessage[] = [
      {
        outlookMessageId: "msg-old",
        outlookThreadId: "thread-abc",
        receivedAt: "2026-05-01T10:00:00.000Z",
        fromName: "Jane Doe",
        fromEmail: "jane@acme.com",
        toEmails: ["owner@astraea.example"],
        subject: "Quick question on Astraea",
        bodyText: "First note",
        targetInbox: "owner@astraea.example",
      },
      {
        outlookMessageId: "msg-new",
        outlookThreadId: "thread-abc",
        receivedAt: "2026-05-01T10:10:00.000Z",
        fromName: "Jane Doe",
        fromEmail: "jane@acme.com",
        toEmails: ["owner@astraea.example"],
        subject: "Re: Quick question on Astraea",
        bodyText: "Latest note",
        targetInbox: "owner@astraea.example",
      },
    ];
    const invoke = fakeInvoke("Sure, happy to chat.");

    const out = await makeDraft(
      { prompt: "Reply", threadId: "msg-old" },
      baseDeps({ readInbox: fakeReadInbox(messages), invoke }),
    );

    expect(out.subject).toBe("Re: Quick question on Astraea");
    const promptArg = invoke.mock.calls[0]?.[0]?.prompt as string;
    expect(promptArg).toContain("First note");
    expect(promptArg).toContain("Latest note");
  });

  test("already-answered thread rejects instead of making another draft", async () => {
    const messages: InboxMessage[] = [
      {
        outlookMessageId: "msg-1",
        outlookThreadId: "thread-abc",
        receivedAt: "2026-05-01T10:00:00.000Z",
        fromName: "Jane Doe",
        fromEmail: "jane@acme.com",
        toEmails: ["owner@astraea.example"],
        subject: "Quick question on Astraea",
        bodyText: "Hi Josh, can we hop on a call?",
        targetInbox: "owner@astraea.example",
        hasLaterOutbound: true,
      },
    ];
    const invoke = fakeInvoke("must not happen");

    await expect(
      makeDraft(
        { prompt: "Reply", threadId: "thread-abc" },
        baseDeps({ readInbox: fakeReadInbox(messages), invoke }),
      ),
    ).rejects.toBeInstanceOf(DraftAlreadyHandledError);
    expect(invoke).toHaveBeenCalledTimes(0);
  });

  test("B-10: threadId not in inbox window → degraded warning + thread citation in response", async () => {
    // Empty inbox → summariseThread returns text:"" → degradation path.
    const readInbox = fakeReadInbox([]);
    const invoke = fakeInvoke("ok");
    const req: DraftRequest = {
      prompt: "Re: long-archived thread",
      threadId: "thread-archived",
      recipientEmail: "x@y.z",
    };
    const out = await makeDraft(req, baseDeps({ readInbox, invoke }));
    expect(readInbox).toHaveBeenCalledTimes(1);
    expect(out.warnings).toBeDefined();
    expect(out.warnings?.[0].kind).toBe("thread-not-found");
    expect(out.citations.find((c) => c.source === "thread" && c.refKey === "not-found")).toBeTruthy();
  });

  test("B-10: readInbox throws → thread-load-failed warning surfaced, draft still returned", async () => {
    const readInbox = mock(async () => {
      throw new Error("osascript timed out");
    });
    const invoke = fakeInvoke("ok");
    const out = await makeDraft(
      { prompt: "Re: thread x", threadId: "thread-x", recipientEmail: "x@y.z" },
      baseDeps({ readInbox: readInbox as unknown as MakeDraftDeps["readInbox"], invoke }),
    );
    expect(out.warnings?.[0].kind).toBe("thread-load-failed");
    expect(out.body).toBeTruthy();
  });

  test("HYPER_API_KEY unset → askHyper is NOT called, no hyper citation, no error", async () => {
    delete process.env.HYPER_API_KEY;
    const askHyper = mock(async () => "should not be called");
    const out = await makeDraft(
      { prompt: "hello", recipientEmail: "a@b.c" },
      baseDeps({ askHyper }),
    );
    expect(askHyper).toHaveBeenCalledTimes(0);
    expect(out.citations.find((c) => c.source === "hyper")).toBeUndefined();
    expect(out.body).toBeTruthy();
  });

  test("askHyper throws → swallowed, no hyper citation, draft still returned", async () => {
    const askHyper = mock(async () => {
      throw new Error("hyper down");
    });
    const out = await makeDraft(
      { prompt: "hi", recipientEmail: "a@b.c" },
      baseDeps({ askHyper }),
    );
    expect(askHyper).toHaveBeenCalledTimes(1);
    expect(out.citations.find((c) => c.source === "hyper")).toBeUndefined();
    expect(out.body).toBeTruthy();
  });

  test("findFreeSlots throws CalendarNotConnectedError → adds 'not-connected' citation, no slots in prompt, no throw", async () => {
    const findFreeSlots = mock(async () => {
      throw new CalendarNotConnectedError();
    });
    const invoke = fakeInvoke("Body");
    const out = await makeDraft(
      { prompt: "Schedule a meeting?", recipientEmail: "a@b.c" },
      baseDeps({ findFreeSlots, invoke }),
    );
    const calCite = out.citations.find((c) => c.source === "calendar");
    expect(calCite?.refKey).toBe("not-connected");
    expect(calCite?.snippet).toMatch(/oauth/i);

    const promptArg = invoke.mock.calls[0]?.[0]?.prompt as string;
    // Prompt shouldn't claim slots when none were retrieved
    expect(promptArg).not.toMatch(/free slots:/i);
  });

  test("invoke return body is propagated to DraftResponse.body", async () => {
    const invoke = fakeInvoke("EXACT-DRAFT-BODY-12345");
    const out = await makeDraft(
      { prompt: "hi", recipientEmail: "a@b.c" },
      baseDeps({ invoke }),
    );
    expect(out.body).toBe("EXACT-DRAFT-BODY-12345");
  });

  test("transient model timeout returns deterministic fallback draft with warning", async () => {
    const invoke = mock(async () => {
      throw new Error("Request timed out.");
    });
    const out = await makeDraft(
      {
        prompt: "Test draft for codex-fixes-9 C-016. One sentence.",
        recipientEmail: "owner@astraea.example",
        recipientName: "Josh",
      },
      baseDeps({ invoke }),
    );
    expect(out.to).toBe("owner@astraea.example");
    expect(out.body).toContain("Hi Josh");
    expect(out.body).not.toMatch(/[A-Za-z0-9._%+-]+@(?!stanford\.edu)/);
    expect(out.warnings?.[0].kind).toBe("llm-unavailable");
  });

  test("missing prompt rejects with a clear error", async () => {
    await expect(
      makeDraft({ prompt: "" }, baseDeps()),
    ).rejects.toThrow(/prompt/);
  });

  test("hyper citation snippet is truncated to ~200 chars", async () => {
    const longText = "x".repeat(500);
    const askHyper = fakeAskHyper(longText);
    const out = await makeDraft(
      { prompt: "hi", recipientEmail: "a@b.c" },
      baseDeps({ askHyper }),
    );
    const cite = out.citations.find((c) => c.source === "hyper");
    expect(cite?.snippet.length).toBeLessThanOrEqual(210);
  });

  test("subject without thread is generated from prompt's first line", async () => {
    const out = await makeDraft(
      {
        prompt: "Intro to Acme partnerships team\n\nLet's connect them.",
        recipientEmail: "a@b.c",
      },
      baseDeps(),
    );
    expect(out.subject).toContain("Intro to Acme partnerships team");
    expect(out.subject).not.toMatch(/^Re: /);
  });
});
