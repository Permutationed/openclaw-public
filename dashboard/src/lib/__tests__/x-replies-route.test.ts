import { describe, expect, test, mock, beforeEach, afterEach, afterAll } from "bun:test";
import { promises as fs } from "node:fs";
import type { ReplySuggestion } from "@/lib/x/replies";
import type { GateOutcome } from "@/lib/x/gate";

const TEST_REPLIES_FILE = "/tmp/openclaw-test-replies.jsonl";

/**
 * BUG_AUDIT #057: GET /api/x/replies now line-streams REPLIES_FILE for the
 * sentToday count instead of calling readAll(). Tests that exercise GET
 * must materialize suggestionsState to disk at the mocked path so the
 * route observes the same data the readAll() mock returns.
 */
async function writeSuggestionsToDisk(items: ReplySuggestion[]): Promise<void> {
  const lines = items.map((s) => JSON.stringify(s)).join("\n") + (items.length ? "\n" : "");
  await fs.writeFile(TEST_REPLIES_FILE, lines, "utf8");
}

async function clearSuggestionsOnDisk(): Promise<void> {
  await fs.rm(TEST_REPLIES_FILE, { force: true });
}

let suggestionsState: ReplySuggestion[] = [];
let mutedKeywords: string[] = [];

const enqueueAndRouteMock = mock(
  async (_args: {
    body: string;
    kind: "post" | "reply";
    replyToUrl?: string;
  }): Promise<GateOutcome> => ({
    outcome: "draft_kept",
    item: {
      id: "queue-1",
      recipient: _args.replyToUrl ?? "",
      body: _args.body,
      vendor: "browser",
      kind: _args.kind,
      replyToUrl: _args.replyToUrl,
      status: "queued",
      createdAt: "2026-05-04T12:00:00.000Z",
    },
    modeUsed: "draft_only",
  }),
);

function utcMidnightIso(): string {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0),
  ).toISOString();
}

// Defensive completeness: bun's `mock.module` is process-wide, so this must
// declare every value export of `@/lib/x/gate`. Otherwise other test files
// that import from gate will see `undefined` for missing exports.
mock.module("@/lib/x/gate", () => ({
  enqueueAndRoute: enqueueAndRouteMock,
  startOfTodayUtcIso: utcMidnightIso,
  extractReplyTarget: (_url: string) => ({ handle: null, canonical: false }),
  gatedSendExistingItem: async () => ({ ok: false, error: "stub" }),
  // [BUG-C-22] Added when enforceDailyCaps started using a journal
  // collapse helper. The mock must mirror every value export of the
  // real module or sibling test files crash with `Export named 'X' not
  // found`.
  collapseJournalById: <T>(items: T[]) => items,
}));

mock.module("@/lib/route-auth", () => ({
  requireRouteAuth: () => ({ ok: true }),
  withRouteAuth: <TCtx>(handler: (req: Request, ctx: TCtx) => Promise<Response>) =>
    async (req: Request, ctx: TCtx) => handler(req, ctx),
}));

// IMPORTANT: bun's `mock.module` is process-wide and persists across test
// files. This mock MUST cover every export from `@/lib/x/replies` —
// otherwise other test files (and any source module that transitively
// imports `@/lib/x/replies`) will see `undefined` for the missing exports
// and crash with `SyntaxError: Export named 'X' not found`. Keep this in
// sync with the real module: REPLIES_FILE, MUTE_KEYWORDS_FILE,
// appendSuggestion, readAll, setSuggestionStatus, updateSuggestion,
// transitionSuggestion, getPending, getMutedKeywords, addMutedKeyword.
mock.module("@/lib/x/replies", () => ({
  REPLIES_FILE: () => TEST_REPLIES_FILE,
  MUTE_KEYWORDS_FILE: () => "/tmp/openclaw-test-mute-keywords.txt",
  appendSuggestion: async (s: ReplySuggestion) => {
    suggestionsState.push({ ...s });
  },
  readAll: async () => suggestionsState.map((s) => ({ ...s })),
  getPending: async (limit?: number) => {
    const pending = suggestionsState
      .filter((s) => s.status === "pending")
      .sort((a, b) =>
        a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
      );
    return typeof limit === "number" ? pending.slice(0, limit) : pending;
  },
  setSuggestionStatus: async (
    id: string,
    status: ReplySuggestion["status"],
    errorMessage?: string,
  ) => {
    const idx = suggestionsState.findIndex((s) => s.id === id);
    if (idx < 0) return null;
    const updated: ReplySuggestion = {
      ...suggestionsState[idx],
      status,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(status === "sent" ? { sentAt: new Date().toISOString() } : {}),
    };
    suggestionsState[idx] = updated;
    return updated;
  },
  updateSuggestion: async (
    id: string,
    patch: (s: ReplySuggestion) => ReplySuggestion,
  ) => {
    const idx = suggestionsState.findIndex((s) => s.id === id);
    if (idx < 0) return null;
    const updated = patch(suggestionsState[idx]);
    suggestionsState[idx] = updated;
    return updated;
  },
  // Atomic transition mock — mirrors the real-module shape. Crucially
  // synchronous: the mock state is in-memory so we don't need a lock, and
  // the test for the concurrent-send race intentionally builds an
  // artificial `await` between claim and "send" so that two POSTs can
  // race past `getReplyAndCheck` even with this synchronous mock.
  transitionSuggestion: async (
    id: string,
    expectedFrom: ReplySuggestion["status"] | ReplySuggestion["status"][],
    patch: (s: ReplySuggestion) => ReplySuggestion,
  ) => {
    const allowed = new Set<ReplySuggestion["status"]>(
      Array.isArray(expectedFrom) ? expectedFrom : [expectedFrom],
    );
    const idx = suggestionsState.findIndex((s) => s.id === id);
    if (idx < 0) return { ok: false, reason: "not_found" };
    if (!allowed.has(suggestionsState[idx].status)) {
      return {
        ok: false,
        reason: "wrong_status",
        suggestion: { ...suggestionsState[idx] },
      };
    }
    const updated = patch(suggestionsState[idx]);
    suggestionsState[idx] = updated;
    return { ok: true, suggestion: { ...updated } };
  },
  getMutedKeywords: async () => mutedKeywords.slice(),
  addMutedKeyword: async (keyword: string) => {
    const trimmed = keyword.trim();
    if (!trimmed) return;
    if (!mutedKeywords.some((k) => k.toLowerCase() === trimmed.toLowerCase())) {
      mutedKeywords.push(trimmed);
    }
  },
}));

function makeReq(method: "GET" | "POST", body?: unknown): Request {
  return new Request("http://127.0.0.1:3000/api/x/replies", {
    method,
    headers: {
      "content-type": "application/json",
      origin: "http://127.0.0.1:3000",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function suggestion(overrides: Partial<ReplySuggestion> = {}): ReplySuggestion {
  return {
    id: "sug-1",
    mentionId: "mention-1",
    mentionTweetId: "1000",
    authorHandle: "alice",
    authorName: "Alice",
    originalText: "@you what about agents?",
    originalUrl: "https://x.com/alice/status/1000",
    suggestedReply: "agents are tools, not employees",
    confidence: 0.8,
    usedKbIds: [],
    status: "pending",
    createdAt: "2026-05-04T10:00:00.000Z",
    ...overrides,
  };
}

beforeEach(async () => {
  suggestionsState = [];
  mutedKeywords = [];
  enqueueAndRouteMock.mockClear();
  await clearSuggestionsOnDisk();
});

afterEach(async () => {
  enqueueAndRouteMock.mockClear();
  await clearSuggestionsOnDisk();
});

// Cross-file isolation: bun's `mock.module()` is process-wide and persists
// across test files. `mock.restore()` does NOT undo it (see bun docs). The
// only working strategy is to re-mock each module with the real exports
// after this file's tests finish, using a query-string cache-bypass to
// import the real module while it's still mocked. This requires the
// original mocks above to declare every export name (Option A) so that
// when we override here, every key already has a slot.
afterAll(async () => {
  const cb = `?bypass=${Math.random()}`;
  const realReplies = await import(`@/lib/x/replies${cb}`);
  const realGate = await import(`@/lib/x/gate${cb}`);
  const realAuth = await import(`@/lib/route-auth${cb}`);
  mock.module(
    "@/lib/x/replies",
    () =>
      Object.fromEntries(
        Object.keys(realReplies).map((k) => [k, (realReplies as Record<string, unknown>)[k]]),
      ),
  );
  mock.module(
    "@/lib/x/gate",
    () =>
      Object.fromEntries(
        Object.keys(realGate).map((k) => [k, (realGate as Record<string, unknown>)[k]]),
      ),
  );
  mock.module(
    "@/lib/route-auth",
    () =>
      Object.fromEntries(
        Object.keys(realAuth).map((k) => [k, (realAuth as Record<string, unknown>)[k]]),
      ),
  );
  mock.restore();
});

describe("GET /api/x/replies", () => {
  test("returns pending list, sentToday count, awaiting count", async () => {
    const todayUtc = new Date(
      Date.UTC(
        new Date().getUTCFullYear(),
        new Date().getUTCMonth(),
        new Date().getUTCDate(),
        12,
        0,
        0,
      ),
    ).toISOString();
    const yesterdayUtc = new Date(
      Date.UTC(
        new Date().getUTCFullYear(),
        new Date().getUTCMonth(),
        new Date().getUTCDate() - 1,
        12,
        0,
        0,
      ),
    ).toISOString();
    suggestionsState = [
      suggestion({ id: "p1", status: "pending", createdAt: "2026-05-04T09:00:00.000Z" }),
      suggestion({ id: "p2", status: "pending", createdAt: "2026-05-04T11:00:00.000Z" }),
      suggestion({ id: "s1", status: "sent", sentAt: todayUtc }),
      suggestion({ id: "s2", status: "sent", sentAt: todayUtc }),
      suggestion({ id: "s3", status: "sent", sentAt: yesterdayUtc }),
      suggestion({ id: "k1", status: "skipped" }),
    ];
    // BUG_AUDIT #057: GET line-streams REPLIES_FILE to compute sentToday;
    // mirror suggestionsState onto disk so the route observes the same data.
    await writeSuggestionsToDisk(suggestionsState);
    const { GET } = await import("@/app/api/x/replies/route");
    const res = await GET(makeReq("GET"));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      pending: ReplySuggestion[];
      sentToday: number;
      awaiting: number;
    };
    expect(json.ok).toBe(true);
    expect(json.pending.length).toBe(2);
    // Newest first.
    expect(json.pending[0].id).toBe("p2");
    expect(json.pending[1].id).toBe("p1");
    expect(json.sentToday).toBe(2);
    expect(json.awaiting).toBe(2);
  });

  test("caps pending at 50", async () => {
    suggestionsState = Array.from({ length: 75 }, (_, i) =>
      suggestion({
        id: `p${i}`,
        status: "pending",
        // All same createdAt is fine; cap test only cares about count.
        createdAt: "2026-05-04T09:00:00.000Z",
      }),
    );
    const { GET } = await import("@/app/api/x/replies/route");
    const res = await GET(makeReq("GET"));
    const json = (await res.json()) as { pending: ReplySuggestion[]; awaiting: number };
    expect(json.pending.length).toBe(50);
    expect(json.awaiting).toBe(50);
  });
});

describe("POST /api/x/replies action=send", () => {
  test("sends through gate using suggestedReply, marks sent on success", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "pending" })];
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "send", id: "sug-1" }));
    expect(res.status).toBe(200);
    expect(enqueueAndRouteMock).toHaveBeenCalledTimes(1);
    const args = enqueueAndRouteMock.mock.calls[0]?.[0];
    expect(args).toEqual({
      kind: "reply",
      body: "agents are tools, not employees",
      replyToUrl: "https://x.com/alice/status/1000",
    });
    const json = (await res.json()) as {
      ok: boolean;
      suggestion: ReplySuggestion;
      outcome: GateOutcome;
    };
    expect(json.ok).toBe(true);
    expect(json.suggestion.status).toBe("sent");
    expect(json.outcome.outcome).toBe("draft_kept");
  });

  test("uses editedText when provided", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "pending" })];
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(
      makeReq("POST", {
        action: "send",
        id: "sug-1",
        editedText: "edited reply text",
      }),
    );
    expect(res.status).toBe(200);
    const args = enqueueAndRouteMock.mock.calls[0]?.[0];
    expect(args?.body).toBe("edited reply text");
  });

  test("404 when suggestion does not exist", async () => {
    suggestionsState = [];
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "send", id: "missing" }));
    expect(res.status).toBe(404);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(false);
    expect(enqueueAndRouteMock).not.toHaveBeenCalled();
  });

  test("409 when suggestion is not pending", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "sent" })];
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "send", id: "sug-1" }));
    expect(res.status).toBe(409);
    expect(enqueueAndRouteMock).not.toHaveBeenCalled();
  });

  test("on gate failure: marks status=error and surfaces message", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "pending" })];
    enqueueAndRouteMock.mockImplementationOnce(async () => {
      throw new Error("X gate exploded");
    });
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "send", id: "sug-1" }));
    const json = (await res.json()) as { ok: boolean; error?: string };
    expect(json.ok).toBe(false);
    expect(json.error).toContain("X gate exploded");
    expect(suggestionsState[0].status).toBe("error");
    expect(suggestionsState[0].errorMessage).toContain("X gate exploded");
  });

  // BUG-C-10: concurrent send must not double-post.
  //
  // Two POSTs racing for the same `pending` suggestion. The first
  // transitions pending → sending (atomic claim) and proceeds to the
  // gate. The second observes status=sending and 409s WITHOUT calling the
  // gate. The artificial async barrier on the gate mock guarantees both
  // requests are in-flight before either resolves, so we genuinely
  // exercise the concurrency window.
  test("concurrent send: only one POST hits the gate, the other 409s", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "pending" })];

    // Hold the gate response until we've started both POSTs. This
    // simulates the slow-gate-call window where the bug originally
    // manifested as a double-post.
    let releaseGate: (v: GateOutcome) => void = () => {};
    const gatePromise = new Promise<GateOutcome>((resolve) => {
      releaseGate = resolve;
    });
    enqueueAndRouteMock.mockImplementationOnce(async () => gatePromise);

    const { POST } = await import("@/app/api/x/replies/route");
    const reqA = POST(makeReq("POST", { action: "send", id: "sug-1" }));
    const reqB = POST(makeReq("POST", { action: "send", id: "sug-1" }));

    // Yield so both handlers reach the atomic-claim step before the gate
    // resolves.
    await new Promise((r) => setTimeout(r, 10));

    releaseGate({
      outcome: "auto_sent",
      item: {
        id: "queue-1",
        recipient: "https://x.com/alice/status/1000",
        body: "agents are tools, not employees",
        vendor: "browser",
        kind: "reply",
        replyToUrl: "https://x.com/alice/status/1000",
        status: "sent",
        createdAt: "2026-05-04T12:00:00.000Z",
        sentAt: "2026-05-04T12:00:00.500Z",
      },
      modeUsed: "auto_post",
    });

    const [resA, resB] = await Promise.all([reqA, reqB]);
    const [bodyA, bodyB] = await Promise.all([resA.json(), resB.json()]);

    // Exactly ONE went through the gate.
    expect(enqueueAndRouteMock).toHaveBeenCalledTimes(1);

    // One winner (200), one loser (409). Order is non-deterministic.
    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([200, 409]);

    const winner = resA.status === 200 ? bodyA : bodyB;
    const loser = resA.status === 409 ? bodyA : bodyB;
    expect((winner as { ok: boolean }).ok).toBe(true);
    expect((loser as { ok: boolean; error?: string }).ok).toBe(false);
    expect((loser as { error?: string }).error).toContain("status=sending");

    // Final on-disk status reflects the gate outcome (auto_sent → sent).
    expect(suggestionsState[0].status).toBe("sent");
  });

  // BUG-C-11: outcome-aware status mapping. Each non-success gate outcome
  // must NOT mark the suggestion as "sent".
  test("gate outcome=auto_sent → status=sent, ok=true", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "pending" })];
    enqueueAndRouteMock.mockImplementationOnce(async () => ({
      outcome: "auto_sent",
      item: {
        id: "queue-1",
        recipient: "",
        body: "x",
        vendor: "browser",
        kind: "reply",
        status: "sent",
        createdAt: "2026-05-04T12:00:00.000Z",
      },
      modeUsed: "auto_post",
    }));
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "send", id: "sug-1" }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      suggestion: ReplySuggestion;
    };
    expect(json.ok).toBe(true);
    expect(json.suggestion.status).toBe("sent");
    expect(suggestionsState[0].status).toBe("sent");
  });

  test("gate outcome=denied → status=error with outcome.message, ok=false, 409", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "pending" })];
    enqueueAndRouteMock.mockImplementationOnce(async () => ({
      outcome: "denied",
      item: {
        id: "queue-1",
        recipient: "",
        body: "x",
        vendor: "browser",
        kind: "reply",
        status: "denied",
        createdAt: "2026-05-04T12:00:00.000Z",
      },
      modeUsed: "approval",
      message: "denied by approver",
    }));
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "send", id: "sug-1" }));
    expect(res.status).toBe(409);
    const json = (await res.json()) as { ok: boolean; error?: string };
    expect(json.ok).toBe(false);
    expect(json.error).toContain("denied by approver");
    expect(suggestionsState[0].status).toBe("error");
    expect(suggestionsState[0].errorMessage).toBe("denied by approver");
  });

  test("gate outcome=paused → status=error", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "pending" })];
    enqueueAndRouteMock.mockImplementationOnce(async () => ({
      outcome: "paused",
      item: {
        id: "queue-1",
        recipient: "",
        body: "x",
        vendor: "browser",
        kind: "reply",
        status: "denied",
        createdAt: "2026-05-04T12:00:00.000Z",
      },
      modeUsed: "auto_post",
      message: "X outbound is paused",
    }));
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "send", id: "sug-1" }));
    expect(res.status).toBe(409);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(false);
    expect(suggestionsState[0].status).toBe("error");
    expect(suggestionsState[0].errorMessage).toContain("paused");
  });

  test("gate outcome=auto_failed → status=error with outcome.message", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "pending" })];
    enqueueAndRouteMock.mockImplementationOnce(async () => ({
      outcome: "auto_failed",
      item: {
        id: "queue-1",
        recipient: "",
        body: "x",
        vendor: "browser",
        kind: "reply",
        status: "error",
        createdAt: "2026-05-04T12:00:00.000Z",
        errorMessage: "rules violation: too long",
      },
      modeUsed: "auto_post",
      message: "rules violation: too long",
    }));
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "send", id: "sug-1" }));
    expect(res.status).toBe(409);
    const json = (await res.json()) as { ok: boolean; error?: string };
    expect(json.ok).toBe(false);
    expect(json.error).toContain("rules violation");
    expect(suggestionsState[0].status).toBe("error");
    expect(suggestionsState[0].errorMessage).toContain("rules violation");
  });

  test("gate outcome=pending_approval → suggestion stays at sending, ok=true", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "pending" })];
    enqueueAndRouteMock.mockImplementationOnce(async () => ({
      outcome: "pending_approval",
      item: {
        id: "queue-1",
        recipient: "",
        body: "x",
        vendor: "browser",
        kind: "reply",
        status: "pending_approval",
        createdAt: "2026-05-04T12:00:00.000Z",
      },
      modeUsed: "approval",
    }));
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "send", id: "sug-1" }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      suggestion: ReplySuggestion;
    };
    expect(json.ok).toBe(true);
    expect(json.suggestion.status).toBe("sending");
    expect(suggestionsState[0].status).toBe("sending");
  });

  test("gate outcome=approved_sent → status=sent", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "pending" })];
    enqueueAndRouteMock.mockImplementationOnce(async () => ({
      outcome: "approved_sent",
      item: {
        id: "queue-1",
        recipient: "",
        body: "x",
        vendor: "browser",
        kind: "reply",
        status: "sent",
        createdAt: "2026-05-04T12:00:00.000Z",
      },
      modeUsed: "approval",
    }));
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "send", id: "sug-1" }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; suggestion: ReplySuggestion };
    expect(json.ok).toBe(true);
    expect(json.suggestion.status).toBe("sent");
  });
});

describe("POST /api/x/replies action=skip", () => {
  test("sets status to skipped", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "pending" })];
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "skip", id: "sug-1" }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; suggestion: ReplySuggestion };
    expect(json.ok).toBe(true);
    expect(json.suggestion.status).toBe("skipped");
  });

  test("404 when not found", async () => {
    suggestionsState = [];
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "skip", id: "missing" }));
    expect(res.status).toBe(404);
  });
});

describe("POST /api/x/replies action=edit", () => {
  test("updates suggestedReply", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "pending" })];
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(
      makeReq("POST", { action: "edit", id: "sug-1", editedText: "new body" }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; suggestion: ReplySuggestion };
    expect(json.ok).toBe(true);
    expect(json.suggestion.suggestedReply).toBe("new body");
  });

  test("rejects empty editedText with 400", async () => {
    suggestionsState = [suggestion({ id: "sug-1", status: "pending" })];
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(
      makeReq("POST", { action: "edit", id: "sug-1", editedText: "   " }),
    );
    expect(res.status).toBe(400);
  });

  test("404 when not found", async () => {
    suggestionsState = [];
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(
      makeReq("POST", { action: "edit", id: "missing", editedText: "x" }),
    );
    expect(res.status).toBe(404);
  });
});

describe("POST /api/x/replies action=mute-keyword", () => {
  test("adds the keyword", async () => {
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(
      makeReq("POST", { action: "mute-keyword", keyword: "spam" }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(true);
    expect(mutedKeywords).toContain("spam");
  });

  test("rejects empty keyword with 400", async () => {
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(
      makeReq("POST", { action: "mute-keyword", keyword: "  " }),
    );
    expect(res.status).toBe(400);
  });
});

describe("POST /api/x/replies action validation", () => {
  test("rejects unknown action with 400", async () => {
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "burn-it-down", id: "x" }));
    expect(res.status).toBe(400);
  });

  test("rejects missing id on send/skip/edit with 400", async () => {
    const { POST } = await import("@/app/api/x/replies/route");
    const res = await POST(makeReq("POST", { action: "send" }));
    expect(res.status).toBe(400);
  });
});
