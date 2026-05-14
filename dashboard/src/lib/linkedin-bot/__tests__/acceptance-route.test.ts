import { describe, expect, test, mock, beforeEach, afterAll } from "bun:test";
import type { PollAcceptanceResult } from "@/lib/linkedin-bot/acceptance";

// We mock @/lib/linkedin-bot/acceptance to control pollAcceptance() and
// sendAcceptanceDigest() return shapes, then drive POST /api/linkedin/acceptance
// to verify the route's status / ok mapping (BUG-A-1, BUG-A-2).

let pollResult: PollAcceptanceResult = {
  ok: true,
  pendingScraped: 0,
  newlyAccepted: 0,
  newlyWithdrawn: 0,
  note: "no targets to watch",
  startedAt: "2026-05-04T00:00:00.000Z",
  endedAt: "2026-05-04T00:00:00.001Z",
};
let digestResult: { delivered: boolean; count: number; note: string } = {
  delivered: false,
  count: 0,
  note: "nothing to digest",
};

// Defensive completeness: bun's `mock.module` is process-wide, so this
// must declare every value export of `@/lib/linkedin-bot/acceptance`.
mock.module("@/lib/linkedin-bot/acceptance", () => ({
  pollAcceptance: async () => pollResult,
  sendAcceptanceDigest: async () => digestResult,
  readAcceptanceState: async () => ({ perTarget: {}, pendingDigest: [] }),
  buildAcceptanceResponse: () => ({
    counts: { pending: 0, accepted: 0, unknown: 0, withdrawn: 0 },
    pendingDigestSize: 0,
    lastPollAt: null,
    lastDigestAt: null,
  }),
  canonicalizeProfileUrl: (s: string) => s,
  applyWithdrawn: (state: unknown) => ({ state, changed: false }),
  setWithdrawn: async () => ({ ok: true, changed: false }),
}));

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/route-auth", () => ({
  requireRouteAuth: () => ({ ok: true }),
  withRouteAuth: <TCtx>(handler: (req: Request, ctx: TCtx) => Promise<Response>) =>
    async (req: Request, ctx: TCtx) => handler(req, ctx),
}));

const { POST } = await import("@/app/api/linkedin/acceptance/route");

function makePost(body: unknown): Request {
  return new Request("http://127.0.0.1:3000/api/linkedin/acceptance", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  pollResult = {
    ok: true,
    pendingScraped: 0,
    newlyAccepted: 0,
    newlyWithdrawn: 0,
    note: "no targets to watch",
    startedAt: "2026-05-04T00:00:00.000Z",
    endedAt: "2026-05-04T00:00:00.001Z",
  };
  digestResult = { delivered: false, count: 0, note: "nothing to digest" };
});

describe("POST /api/linkedin/acceptance — poll (BUG-A-1)", () => {
  test("ok:true result -> 200 with ok:true", async () => {
    pollResult = { ...pollResult, ok: true, note: "pending=3" };
    const res = await POST(makePost({ action: "poll" }), {} as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
  });

  test("ok:false note='not logged in' -> 502 with ok:false (no longer hidden as success)", async () => {
    pollResult = { ...pollResult, ok: false, note: "not logged in" };
    const res = await POST(makePost({ action: "poll" }), {} as never);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.result.note).toBe("not logged in");
  });

  test("ok:false note='cooldown:throttle' -> 502 (cooldown is a failure for the poll)", async () => {
    pollResult = { ...pollResult, ok: false, note: "cooldown:throttle" };
    const res = await POST(makePost({ action: "poll" }), {} as never);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });

  test("ok:false note='blank-scrape: zero pending anchors but 4 previously-pending in state' -> 502", async () => {
    pollResult = {
      ...pollResult,
      ok: false,
      note: "blank-scrape: zero pending anchors but 4 previously-pending in state",
    };
    const res = await POST(makePost({ action: "poll" }), {} as never);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });
});

describe("POST /api/linkedin/acceptance — digest (BUG-A-2)", () => {
  test("delivered:true count>0 -> 200 ok:true", async () => {
    digestResult = { delivered: true, count: 3, note: "" };
    const res = await POST(makePost({ action: "digest" }), {} as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
  });

  test("delivered:false count>0 (real delivery failure) -> 502 ok:false", async () => {
    digestResult = {
      delivered: false,
      count: 4,
      note: "telegram_token_missing",
    };
    const res = await POST(makePost({ action: "digest" }), {} as never);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.result.note).toBe("telegram_token_missing");
  });

  test("delivered:false count===0 (nothing to digest) -> 200 ok:true (legitimate empty queue)", async () => {
    digestResult = { delivered: false, count: 0, note: "nothing to digest" };
    const res = await POST(makePost({ action: "digest" }), {} as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
  });
});

// Cross-file isolation: bun's `mock.module()` is process-wide and persists
// across test files. Re-mock with the real exports after this file's tests
// finish so other test files (e.g. acceptance-response.test.ts) see real
// implementations.
afterAll(async () => {
  const cb = `?bypass=${Math.random()}`;
  const realAcceptance = await import(`@/lib/linkedin-bot/acceptance${cb}`);
  mock.module("@/lib/linkedin-bot/acceptance", () => ({ ...realAcceptance }));
  const realBoot = await import(`@/server/boot${cb}`);
  mock.module("@/server/boot", () => ({ ...realBoot }));
  const realRouteAuth = await import(`@/lib/route-auth${cb}`);
  mock.module("@/lib/route-auth", () => ({ ...realRouteAuth }));
});
