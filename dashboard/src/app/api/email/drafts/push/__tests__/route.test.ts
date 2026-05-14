import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const closeMock = mock(() => {});
mock.module("@/lib/leads/db", () => ({
  openLeadsDb: () => ({ close: closeMock }),
}));

let pushImpl: (...args: unknown[]) => Promise<unknown>;
const pushMock = mock((...args: unknown[]) => pushImpl(...args));
mock.module("@/lib/leads/draft-pusher", () => ({
  pushPendingDraftsToOutlook: pushMock,
}));

mock.module("@/lib/leads/db-path", () => ({
  resolveLeadsDbPath: () => "/tmp/openclaw-drafts-push-route/leads.sqlite",
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

function makeReq(body: unknown, opts: { auth?: boolean } = {}): Request {
  const headers: Record<string, string> = {
    origin: "http://127.0.0.1:3000",
    "content-type": "application/json",
  };
  if (opts.auth !== false) {
    headers.authorization = "Bearer test-token-for-route-tests-12345";
  }
  return new Request("http://127.0.0.1:3000/api/email/drafts/push", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("POST /api/email/drafts/push", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    closeMock.mockClear();
    pushMock.mockClear();
    pushImpl = async () => ({
      attempted: 2,
      pushed: 2,
      failed: 0,
      skipped: 0,
      errors: [],
      skips: [],
      durationMs: 12,
      targetInbox: "cofounder@astraea.example",
    });
  });

  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("pushes queued drafts for one account", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ targetInbox: "cofounder@astraea.example", limit: 500 }),
      {} as never,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; pushed: number };
    expect(body.ok).toBe(true);
    expect(body.pushed).toBe(2);

    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(pushMock.mock.calls[0]?.[1]).toEqual({
      limit: 200,
      targetInbox: "cofounder@astraea.example",
    });
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  test("invalid account filter is rejected before opening db", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq({ targetInbox: "not-an-email" }), {} as never);
    expect(res.status).toBe(400);
    expect(pushMock).toHaveBeenCalledTimes(0);
    expect(closeMock).toHaveBeenCalledTimes(0);
  });

  test("missing bearer auth: 401, pusher not invoked", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq({}, { auth: false }), {} as never);
    expect(res.status).toBe(401);
    expect(pushMock).toHaveBeenCalledTimes(0);
    expect(closeMock).toHaveBeenCalledTimes(0);
  });

  // Plan F Task 9 — additional coverage

  test("pusher rejection → 500 with error message", async () => {
    pushImpl = async () => {
      throw new Error("Outlook token expired");
    };
    const { POST } = await import("../route");
    const res = await POST(makeReq({ targetInbox: "cofounder@astraea.example" }), {} as never);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Outlook token expired");
  });

  test("db.close() is called even when pusher throws", async () => {
    pushImpl = async () => {
      throw new Error("push failed");
    };
    const { POST } = await import("../route");
    await POST(makeReq({ targetInbox: "cofounder@astraea.example" }), {} as never);
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  test("limit > 200 is clamped to 200", async () => {
    const { POST } = await import("../route");
    await POST(makeReq({ limit: 5000 }), {} as never);
    expect(pushMock).toHaveBeenCalledTimes(1);
    const opts = pushMock.mock.calls[0]?.[1] as { limit: number; targetInbox: string | undefined };
    expect(opts.limit).toBe(200);
  });

  test("limit <= 0 is clamped to 1", async () => {
    const { POST } = await import("../route");
    await POST(makeReq({ limit: -3 }), {} as never);
    expect(pushMock).toHaveBeenCalledTimes(1);
    const opts = pushMock.mock.calls[0]?.[1] as { limit: number; targetInbox: string | undefined };
    expect(opts.limit).toBe(1);
  });

  test("targetInbox is lowercased before reaching the pusher", async () => {
    const { POST } = await import("../route");
    await POST(makeReq({ targetInbox: "Foo@Bar.com" }), {} as never);
    expect(pushMock).toHaveBeenCalledTimes(1);
    const opts = pushMock.mock.calls[0]?.[1] as { limit: number; targetInbox: string | undefined };
    expect(opts.targetInbox).toBe("foo@bar.com");
  });

  test("no targetInbox in body → pusher receives undefined for targetInbox", async () => {
    const { POST } = await import("../route");
    await POST(makeReq({}), {} as never);
    expect(pushMock).toHaveBeenCalledTimes(1);
    const opts = pushMock.mock.calls[0]?.[1] as { limit: number; targetInbox: string | undefined };
    expect(opts.targetInbox).toBeUndefined();
  });

  // TODO(plan-C): Add a 413 oversized-body assertion once Plan C's
  // boundedJsonBody middleware lands on this route. At that point, a
  // request body larger than the configured limit should return 413
  // before the route handler is reached, and pushMock / closeMock
  // should both have been called 0 times.
  test.skip("413 when request body exceeds size limit (plan-C deferred)", async () => {
    // Skipped: boundedJsonBody is not yet applied to this route.
    // Unblock by landing Plan C and removing this skip.
  });
});
