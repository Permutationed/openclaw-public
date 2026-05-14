// dashboard/src/lib/__tests__/voice-state-route.test.ts
//
// [BUG-C-37] /api/voice/state previously had NO auth guard — any local
// process (LAN host, browser via forged Origin) could scrape huddle
// metadata, the active control target, and transcript summaries from
// the dashboard. The fix gates GET through requireRouteAuth.

import {
  describe,
  expect,
  test,
  mock,
  beforeEach,
  afterEach,
  afterAll,
} from "bun:test";

const requireRouteAuthMock = mock((_req: Request) => ({
  ok: true,
}) as { ok: true } | { ok: false; response: Response });

// Process-wide mock; declare every value export so transitively
// importing modules in other test files don't see `undefined`.
mock.module("@/lib/route-auth", () => ({
  requireRouteAuth: requireRouteAuthMock,
  withRouteAuth: <TCtx>(handler: (req: Request, ctx: TCtx) => Promise<Response>) =>
    async (req: Request, ctx: TCtx) => handler(req, ctx),
}));

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
  shutdownBoot: async () => {},
}));

const readVoiceStateMock = mock(async () => ({
  active: false,
  source: null as string | null,
  pid: null as number | null,
  controlTarget: null as string | null,
  recentSummaries: [] as Array<{ summary: string }>,
}));
mock.module("@/lib/voice/state", () => ({
  readVoiceState: readVoiceStateMock,
  __resetVoiceProbeCacheForTests: () => {},
  parseLaunchctlPid: () => null,
}));

import { GET } from "../../app/api/voice/state/route";

function makeReq(): Request {
  return new Request("http://127.0.0.1:3000/api/voice/state", {
    method: "GET",
    headers: { origin: "http://127.0.0.1:3000" },
  });
}

describe("GET /api/voice/state (BUG-C-37)", () => {
  beforeEach(() => {
    requireRouteAuthMock.mockClear();
    readVoiceStateMock.mockClear();
  });
  afterEach(() => {
    requireRouteAuthMock.mockClear();
    readVoiceStateMock.mockClear();
  });

  test("returns 401 when requireRouteAuth rejects (no bearer / cookie)", async () => {
    requireRouteAuthMock.mockImplementationOnce(() => ({
      ok: false,
      response: new Response(JSON.stringify({ error: "auth required" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    }));

    const r = await GET(makeReq());
    expect(r.status).toBe(401);
    // The state reader must NOT have been invoked when auth failed.
    expect(readVoiceStateMock.mock.calls.length).toBe(0);
  });

  test("returns 200 with the voice state when auth passes", async () => {
    requireRouteAuthMock.mockImplementationOnce(() => ({ ok: true }));
    const r = await GET(makeReq());
    expect(r.status).toBe(200);
    const body = (await r.json()) as { active: boolean };
    expect(body.active).toBe(false);
    expect(readVoiceStateMock.mock.calls.length).toBe(1);
  });

  test("source-level: GET handler invokes requireRouteAuth before reading state [hostile-revert guard]", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(
      new URL("../../app/api/voice/state/route.ts", import.meta.url),
      "utf8",
    );
    expect(src).toMatch(/requireRouteAuth\(req\)/);
    // Auth must short-circuit before readVoiceState — guarantee the
    // import + the early-return shape are present.
    expect(src).toMatch(/if \(!guard\.ok\) return guard\.response/);
  });
});

afterAll(async () => {
  // Re-mock with the real exports so subsequent test files don't see
  // the test stubs. Mirrors the pattern in x-mentions-route.test.ts.
  const cb = `?bypass=${Math.random()}`;
  const realAuth = await import(`@/lib/route-auth${cb}`);
  const realBoot = await import(`@/server/boot${cb}`);
  const realState = await import(`@/lib/voice/state${cb}`);
  mock.module(
    "@/lib/route-auth",
    () =>
      Object.fromEntries(
        Object.keys(realAuth).map((k) => [
          k,
          (realAuth as Record<string, unknown>)[k],
        ]),
      ),
  );
  mock.module(
    "@/server/boot",
    () =>
      Object.fromEntries(
        Object.keys(realBoot).map((k) => [
          k,
          (realBoot as Record<string, unknown>)[k],
        ]),
      ),
  );
  mock.module(
    "@/lib/voice/state",
    () =>
      Object.fromEntries(
        Object.keys(realState).map((k) => [
          k,
          (realState as Record<string, unknown>)[k],
        ]),
      ),
  );
});
