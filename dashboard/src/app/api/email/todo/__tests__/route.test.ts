import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

// ---------------------------------------------------------------------------
// Mocks must be installed BEFORE the route module is imported.
// ---------------------------------------------------------------------------

import type { TodoAction } from "@/lib/email/todo";

let getTopActionsImpl: (limit: number) => Promise<TodoAction[]>;
const getTopActionsMock = mock((limit: number, _deps: unknown) =>
  getTopActionsImpl(limit),
);

mock.module("@/lib/email/todo", () => ({
  getTopActions: getTopActionsMock,
}));

const closeMock = mock(() => {});
mock.module("@/lib/leads/db", () => ({
  openLeadsDb: () => ({ close: closeMock }),
}));

// A#3 regression guard: if a future refactor reintroduces an audit
// `appendEvent` call from the GET handler, this counter increments and
// the assertion at the end of "happy path" fails.
const appendEventMock = mock(() => null);
mock.module("@/server/audit", () => ({
  appendEvent: appendEventMock,
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

function makeReq(
  query: string = "",
  opts: { auth?: boolean } = {},
): Request {
  const headers: Record<string, string> = {
    origin: "http://127.0.0.1:3000",
  };
  if (opts.auth !== false) {
    headers.authorization = "Bearer test-token-for-route-tests-12345";
  }
  return new Request(`http://127.0.0.1:3000/api/email/todo${query}`, {
    method: "GET",
    headers,
  });
}

const baseAction: TodoAction = {
  id: "lead-1",
  rank: 1,
  title: "Reply to David Chen (qad.com) — recap + pricing",
  reasoning: "AcmePharma pilot — reply with concrete pricing and propose a call.",
  fromAccount: "owner@astraea.example",
  toEmail: "david@qad.com",
  toName: "David Chen",
  category: "customer",
  confidencePct: 92,
  urgency: "urgent",
  suggestedAction: "draft-reply",
  threadId: "thr-1",
};

describe("GET /api/email/todo", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    getTopActionsMock.mockClear();
    closeMock.mockClear();
    appendEventMock.mockClear();
    getTopActionsImpl = async () => [baseAction];
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("happy path: 200 with actions", async () => {
    const { GET } = await import("../route");
    const res = await GET(makeReq(""), {} as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { actions: TodoAction[] };
    expect(body.actions.length).toBe(1);
    expect(body.actions[0]).toEqual(baseAction);
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  test("default limit 4 is passed when no query param", async () => {
    const { GET } = await import("../route");
    await GET(makeReq(""), {} as never);
    expect(getTopActionsMock).toHaveBeenCalledTimes(1);
    const limitArg = getTopActionsMock.mock.calls[0]?.[0];
    expect(limitArg).toBe(4);
  });

  test("user-supplied limit forwarded when valid", async () => {
    const { GET } = await import("../route");
    await GET(makeReq("?limit=6"), {} as never);
    const limitArg = getTopActionsMock.mock.calls[0]?.[0];
    expect(limitArg).toBe(6);
  });

  test("user-supplied limit clamped to <= 10", async () => {
    const { GET } = await import("../route");
    await GET(makeReq("?limit=99"), {} as never);
    const limitArg = getTopActionsMock.mock.calls[0]?.[0];
    expect(limitArg).toBeLessThanOrEqual(10);
  });

  test("missing bearer auth: 401, getTopActions not invoked", async () => {
    const { GET } = await import("../route");
    const res = await GET(makeReq("", { auth: false }), {} as never);
    expect(res.status).toBe(401);
    expect(getTopActionsMock).toHaveBeenCalledTimes(0);
    expect(closeMock).toHaveBeenCalledTimes(0);
  });

  test("aggregator failure → 500, db still closed", async () => {
    getTopActionsImpl = async () => {
      throw new Error("boom");
    };
    const { GET } = await import("../route");
    const res = await GET(makeReq(""), {} as never);
    expect(res.status).toBe(500);
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  // A#3: GET must NOT append an audit event on every read.
  test("A#3 GET does not call appendEvent (read-only)", async () => {
    const { GET } = await import("../route");
    await GET(makeReq(""), {} as never);
    expect(appendEventMock).toHaveBeenCalledTimes(0);
  });

  // A#3: GET must pass a cache-only invoke deps so getTopActions can't
  // burn Bedrock budget on cache miss.
  test("A#3 GET passes deps.invoke that throws (cache-only)", async () => {
    const { GET } = await import("../route");
    await GET(makeReq(""), {} as never);
    const deps = getTopActionsMock.mock.calls[0]?.[1] as
      | { invoke?: () => Promise<unknown> }
      | undefined;
    expect(deps).toBeDefined();
    expect(typeof deps?.invoke).toBe("function");
    let threw = false;
    try {
      await deps!.invoke!();
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });
});
