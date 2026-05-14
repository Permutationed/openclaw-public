import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Mock: @/lib/leads/db
// ---------------------------------------------------------------------------

const getLeadByIdMock = mock((_id: string) => undefined as unknown);
const updateLeadActionMock = mock((..._args: unknown[]) => undefined);
const transitionLeadActionMock = mock((..._args: unknown[]) => 0 as number);
const closeMock = mock(() => {});
const openLeadsDbMock = mock((_path: string) => ({
  getLeadById: getLeadByIdMock,
  updateLeadAction: updateLeadActionMock,
  transitionLeadAction: transitionLeadActionMock,
  close: closeMock,
}));

mock.module("@/lib/leads/db", () => ({
  openLeadsDb: openLeadsDbMock,
}));

// ---------------------------------------------------------------------------
// Mock: @/lib/channels/email
// ---------------------------------------------------------------------------

let sendViaOutlookImpl: (...args: unknown[]) => Promise<unknown>;
const sendViaOutlookMock = mock((...args: unknown[]) => sendViaOutlookImpl(...args));

mock.module("@/lib/channels/email", () => ({
  sendViaOutlook: sendViaOutlookMock,
}));

// ---------------------------------------------------------------------------
// Mock: @/server/audit
// ---------------------------------------------------------------------------

const appendEventMock = mock((..._args: unknown[]) => undefined);

mock.module("@/server/audit", () => ({
  appendEvent: appendEventMock,
}));

// ---------------------------------------------------------------------------
// HOME is pointed at a real tmp dir so the route's audit-file write
// (json under $HOME/Documents/openclaw-runs/leads/) succeeds without
// touching real user state. We do NOT globally mock `node:fs` — that
// would leak across files (bun:test's mock.module persists for the
// suite) and break tests that need real fs after this one runs.
// ---------------------------------------------------------------------------

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;
const ORIGINAL_HOME = process.env.HOME;
const TEST_HOME = mkdtempSync(join(tmpdir(), "leads-act-test-"));

// ---------------------------------------------------------------------------
// Request factory
// ---------------------------------------------------------------------------

function makeReq(
  body: unknown,
  opts: { auth?: boolean } = {},
): Request {
  const headers: Record<string, string> = {
    origin: "http://127.0.0.1:3000",
    "content-type": "application/json",
  };
  if (opts.auth !== false) {
    headers.authorization = "Bearer test-token-12345";
  }
  return new Request("http://127.0.0.1:3000/api/leads/act", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// Canonical pending lead fixture
// ---------------------------------------------------------------------------

const PENDING_LEAD = {
  id: "lead-abc",
  fromEmail: "alice@example.com",
  subject: "Hello there",
  draftReply: "Hi Alice, thanks for reaching out.",
  action: "pending",
  targetInbox: "me@company.com",
  category: "inbound",
};

const SENT_LEAD = { ...PENDING_LEAD, action: "sent", sentMessageId: "msg_123" };

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("POST /api/leads/act", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    process.env.HOME = TEST_HOME;

    // Reset all mocks between tests
    openLeadsDbMock.mockClear();
    getLeadByIdMock.mockClear();
    updateLeadActionMock.mockClear();
    transitionLeadActionMock.mockClear();
    closeMock.mockClear();
    sendViaOutlookMock.mockClear();
    appendEventMock.mockClear();

    // Safe default implementations
    sendViaOutlookImpl = async () => ({ ok: true, messageId: "msg_123" });
  });

  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
    if (ORIGINAL_HOME === undefined) delete process.env.HOME;
    else process.env.HOME = ORIGINAL_HOME;
  });

  afterAll(() => {
    rmSync(TEST_HOME, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // 1. Happy path: pending → sending → sent → 200
  // -------------------------------------------------------------------------

  test("happy path: pending → sending → sent → 200", async () => {
    // First getLeadById call: lead is pending
    getLeadByIdMock.mockImplementation((id: unknown) => {
      if (id === "lead-abc") return PENDING_LEAD;
      return undefined;
    });
    // transitionLeadAction(pending → sending) returns 1 (claim succeeded)
    transitionLeadActionMock.mockImplementation(
      (_id: unknown, _from: unknown, _to: unknown, _extra: unknown) => 1,
    );
    // After updateLeadAction, second getLeadById returns sent lead
    // (the route calls getLeadById(lead.id) once initially, and once in the success return)
    let getLeadByIdCallCount = 0;
    getLeadByIdMock.mockImplementation((id: unknown) => {
      if (id !== "lead-abc") return undefined;
      getLeadByIdCallCount++;
      if (getLeadByIdCallCount === 1) return PENDING_LEAD;
      return SENT_LEAD;
    });

    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ leadId: "lead-abc", action: "send" }),
      {} as never,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      messageId: string;
      lead: typeof SENT_LEAD;
    };
    expect(body.ok).toBe(true);
    expect(body.messageId).toBe("msg_123");

    // transitionLeadAction(pending → sending) called exactly once
    expect(transitionLeadActionMock).toHaveBeenCalledTimes(1);
    const [claimId, claimFrom, claimTo] = transitionLeadActionMock.mock.calls[0] as [
      string,
      string,
      string,
      unknown,
    ];
    expect(claimId).toBe("lead-abc");
    expect(claimFrom).toBe("pending");
    expect(claimTo).toBe("sending");

    // updateLeadAction(sent, ...) called once
    expect(updateLeadActionMock).toHaveBeenCalledTimes(1);
    const [updId, updState] = updateLeadActionMock.mock.calls[0] as [string, string, unknown];
    expect(updId).toBe("lead-abc");
    expect(updState).toBe("sent");

    // sendViaOutlook called with correct args
    expect(sendViaOutlookMock).toHaveBeenCalledTimes(1);
    const [outlookArgs] = sendViaOutlookMock.mock.calls[0] as [
      {
        to: string[];
        subject: string;
        body: string;
        fromAccount: string | undefined;
      },
    ];
    expect(outlookArgs.to).toEqual(["alice@example.com"]);
    // Subject should be Re:-prefixed (no stacking)
    expect(outlookArgs.subject).toBe("Re: Hello there");
    // Body should be the lead draftReply (no draftOverride provided)
    expect(outlookArgs.body).toBe("Hi Alice, thanks for reaching out.");
    expect(outlookArgs.fromAccount).toBe("me@company.com");

    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // 1b. Happy path: draftOverride used and Re: deduplication works
  // -------------------------------------------------------------------------

  test("happy path: draftOverride is sent; Re: prefix is deduped", async () => {
    const subjectLead = {
      ...PENDING_LEAD,
      subject: "Re: RE: Already prefixed",
      draftReply: "original draft",
    };

    let callCount = 0;
    getLeadByIdMock.mockImplementation((id: unknown) => {
      if (id !== "lead-abc") return undefined;
      callCount++;
      if (callCount === 1) return subjectLead;
      return { ...subjectLead, action: "sent", sentMessageId: "msg_456" };
    });
    transitionLeadActionMock.mockImplementation(() => 1);

    sendViaOutlookImpl = async () => ({ ok: true, messageId: "msg_456" });

    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ leadId: "lead-abc", action: "send", draftOverride: "overridden body" }),
      {} as never,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; messageId: string };
    expect(body.ok).toBe(true);

    const [outlookArgs] = sendViaOutlookMock.mock.calls[0] as [
      { subject: string; body: string },
    ];
    // Stacked Re: prefixes must collapse to a single Re:
    expect(outlookArgs.subject).toBe("Re: Already prefixed");
    // draftOverride takes precedence over lead.draftReply
    expect(outlookArgs.body).toBe("overridden body");
  });

  // -------------------------------------------------------------------------
  // 2. Concurrent double-submit rejected → 409
  // -------------------------------------------------------------------------

  test("concurrent double-submit: transitionLeadAction returns 0 → 409", async () => {
    // First getLeadById: lead is pending
    let callCount = 0;
    getLeadByIdMock.mockImplementation((id: unknown) => {
      if (id !== "lead-abc") return undefined;
      callCount++;
      if (callCount === 1) return PENDING_LEAD;
      // Second call (after transition returns 0): simulate already-sent state
      return { ...PENDING_LEAD, action: "sent" };
    });
    // Claim fails — someone else already claimed it
    transitionLeadActionMock.mockImplementation(() => 0);

    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ leadId: "lead-abc", action: "send" }),
      {} as never,
    );

    expect(res.status).toBe(409);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("lead already sent");

    // Outlook must NOT have been called
    expect(sendViaOutlookMock).toHaveBeenCalledTimes(0);

    // updateLeadAction(sent, ...) must NOT have been called
    expect(updateLeadActionMock).toHaveBeenCalledTimes(0);

    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // 3. Outlook helper THROWS → 502 + revert
  // -------------------------------------------------------------------------

  test("Outlook helper throws → 502 and transitionLeadAction reverts sending → pending", async () => {
    getLeadByIdMock.mockImplementation((id: unknown) =>
      id === "lead-abc" ? PENDING_LEAD : undefined,
    );
    transitionLeadActionMock.mockImplementation(() => 1);
    // Outlook rejects hard
    sendViaOutlookImpl = async () => {
      throw new Error("outlook 500");
    };

    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ leadId: "lead-abc", action: "send" }),
      {} as never,
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("outlook 500");

    // transitionLeadAction called twice: once to claim (pending→sending),
    // once to revert (sending→pending)
    expect(transitionLeadActionMock).toHaveBeenCalledTimes(2);
    const [revertId, revertFrom, revertTo] = transitionLeadActionMock.mock.calls[1] as [
      string,
      string,
      string,
      unknown,
    ];
    expect(revertId).toBe("lead-abc");
    expect(revertFrom).toBe("sending");
    expect(revertTo).toBe("pending");

    // updateLeadAction(sent, ...) must NOT have been called
    expect(updateLeadActionMock).toHaveBeenCalledTimes(0);

    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // 4. Outlook result ok:false → 502 + revert
  // -------------------------------------------------------------------------

  test("Outlook result ok:false → 502 and conditional revert", async () => {
    getLeadByIdMock.mockImplementation((id: unknown) =>
      id === "lead-abc" ? PENDING_LEAD : undefined,
    );
    transitionLeadActionMock.mockImplementation(() => 1);
    // Outlook resolves but with failure
    sendViaOutlookImpl = async () => ({ ok: false, error: "smtp 500" });

    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ leadId: "lead-abc", action: "send" }),
      {} as never,
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("smtp 500");

    // transitionLeadAction: claim + revert
    expect(transitionLeadActionMock).toHaveBeenCalledTimes(2);
    const [revertId, revertFrom, revertTo] = transitionLeadActionMock.mock.calls[1] as [
      string,
      string,
      string,
      unknown,
    ];
    expect(revertId).toBe("lead-abc");
    expect(revertFrom).toBe("sending");
    expect(revertTo).toBe("pending");

    // updateLeadAction(sent, ...) must NOT have been called
    expect(updateLeadActionMock).toHaveBeenCalledTimes(0);

    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // 5. Missing auth → 401
  // -------------------------------------------------------------------------

  test("missing bearer auth → 401, no DB open, no sendViaOutlook", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ leadId: "lead-abc", action: "send" }, { auth: false }),
      {} as never,
    );

    expect(res.status).toBe(401);
    expect(openLeadsDbMock).toHaveBeenCalledTimes(0);
    expect(sendViaOutlookMock).toHaveBeenCalledTimes(0);
  });

  // -------------------------------------------------------------------------
  // 6. Invalid action → 400 (before DB I/O)
  // -------------------------------------------------------------------------

  test("unknown action 'archive' → 400 before any DB I/O", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ leadId: "lead-abc", action: "archive" }),
      {} as never,
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("action must be one of");

    // No DB opened
    expect(openLeadsDbMock).toHaveBeenCalledTimes(0);
    // No Outlook call
    expect(sendViaOutlookMock).toHaveBeenCalledTimes(0);
  });
});
