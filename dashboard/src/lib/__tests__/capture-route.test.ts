import { test, expect, describe, mock, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Source + behavioral guards for /api/capture/route auth gate: no-auth → 401; bugToFix only when explicitly opted in. */
describe("api/capture/route auth gate", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/app/api/capture/route.ts"),
    "utf8",
  );

  test("imports withRouteAuth", () => {
    expect(SRC).toMatch(/import\s*{[^}]*withRouteAuth[^}]*}\s*from\s*"@\/lib\/route-auth"/);
  });

  test("wraps POST handler in withRouteAuth (auth runs before any side-effects)", () => {
    // The withRouteAuth wrapper guarantees the auth check runs before the
    // wrapped body parse / audit / kg / flow execute.
    expect(SRC).toMatch(/export\s+const\s+POST\s*=\s*withRouteAuth\s*\(/);
  });

  test("bugToFix is only invoked when triggerBugToFix === true", () => {
    // The heuristic must be gated on an explicit body flag.
    expect(SRC).toMatch(/triggerBugToFix\s*===\s*true/);
  });
});

describe("api/capture POST handler-invocation behavior (Stream 2 #4)", () => {
  // Mocks must be installed BEFORE the route module is imported.
  const kgAdd = mock(async () => {});
  const auditRecord = mock(() => true);
  const bugToFixMock = mock(async () => ({ ok: true }));
  type AuthResult = { ok: true } | { ok: false; response: Response };
  let requireRouteAuthMock = mock<(_req: unknown) => AuthResult>((_req) => ({ ok: true }));

  mock.module("@/lib/mem0", () => ({
    getKG: () => ({ add: kgAdd }),
  }));
  mock.module("@/lib/audit-log", () => ({
    getAudit: () => ({ record: auditRecord }),
  }));
  mock.module("@/server/boot", () => ({
    ensureBooted: async () => {},
  }));
  mock.module("@/lib/flows/bug-to-fix", () => ({
    bugToFix: bugToFixMock,
  }));
  mock.module("@/lib/route-auth", () => ({
    requireRouteAuth: (req: unknown) => requireRouteAuthMock(req),
    withRouteAuth: <TCtx>(handler: (req: Request, ctx: TCtx) => Promise<Response>) =>
      async (req: Request, ctx: TCtx) => {
        const r = requireRouteAuthMock(req);
        if (!r.ok) return r.response;
        return handler(req, ctx);
      },
  }));

  // Cross-file isolation: bun's `mock.module()` is process-wide and persists
  // across test files. Without this, the always-ok `requireRouteAuth` mock
  // above leaks into downstream tests (e.g. /api/email/* route tests) and
  // makes their "401 without bearer" assertions fail because the mocked
  // guard never produces 401. Re-import the real modules via a query-string
  // cache-bypass and re-mock with their real exports.
  afterAll(async () => {
    const cb = `?bypass=${Math.random()}`;
    const realAuth = await import(`@/lib/route-auth${cb}`);
    const realBoot = await import(`@/server/boot${cb}`);
    const realAudit = await import(`@/lib/audit-log${cb}`);
    const realMem0 = await import(`@/lib/mem0${cb}`);
    const realBugToFix = await import(`@/lib/flows/bug-to-fix${cb}`);
    mock.module("@/lib/route-auth", () =>
      Object.fromEntries(
        Object.keys(realAuth).map((k) => [
          k,
          (realAuth as Record<string, unknown>)[k],
        ]),
      ),
    );
    mock.module("@/server/boot", () =>
      Object.fromEntries(
        Object.keys(realBoot).map((k) => [
          k,
          (realBoot as Record<string, unknown>)[k],
        ]),
      ),
    );
    mock.module("@/lib/audit-log", () =>
      Object.fromEntries(
        Object.keys(realAudit).map((k) => [
          k,
          (realAudit as Record<string, unknown>)[k],
        ]),
      ),
    );
    mock.module("@/lib/mem0", () =>
      Object.fromEntries(
        Object.keys(realMem0).map((k) => [
          k,
          (realMem0 as Record<string, unknown>)[k],
        ]),
      ),
    );
    mock.module("@/lib/flows/bug-to-fix", () =>
      Object.fromEntries(
        Object.keys(realBugToFix).map((k) => [
          k,
          (realBugToFix as Record<string, unknown>)[k],
        ]),
      ),
    );
    mock.restore();
  });

  function makeReq(body: Record<string, unknown>) {
    return new Request("http://127.0.0.1/api/capture", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  test("no auth → 401, no kg/audit/bugToFix invocation", async () => {
    kgAdd.mockClear();
    auditRecord.mockClear();
    bugToFixMock.mockClear();
    requireRouteAuthMock = mock((_req: unknown) => ({
      ok: false as const,
      response: new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
      }),
    }));
    const { POST } = await import("@/app/api/capture/route");
    const res = await POST(
      makeReq({ text: "BUG: nothing works", triggerBugToFix: true }) as never,
      undefined as never,
    );
    expect(res.status).toBe(401);
    expect(kgAdd).toHaveBeenCalledTimes(0);
    expect(auditRecord).toHaveBeenCalledTimes(0);
    expect(bugToFixMock).toHaveBeenCalledTimes(0);
  });

  test("authed but triggerBugToFix unset → ok 200, NO bugToFix call", async () => {
    kgAdd.mockClear();
    auditRecord.mockClear();
    bugToFixMock.mockClear();
    requireRouteAuthMock = mock(() => ({ ok: true as const }));
    const { POST } = await import("@/app/api/capture/route");
    const res = await POST(
      makeReq({ text: "BUG: regression in /x" }) as never,
      undefined as never,
    );
    expect(res.status).toBe(200);
    expect(kgAdd).toHaveBeenCalledTimes(1);
    expect(auditRecord).toHaveBeenCalledTimes(1);
    // The literal-bug heuristic would fire — but triggerBugToFix wasn't true.
    expect(bugToFixMock).toHaveBeenCalledTimes(0);
  });

  test("authed AND triggerBugToFix:true AND bug-shaped text → bugToFix invoked", async () => {
    kgAdd.mockClear();
    auditRecord.mockClear();
    bugToFixMock.mockClear();
    requireRouteAuthMock = mock(() => ({ ok: true as const }));
    const { POST } = await import("@/app/api/capture/route");
    const res = await POST(
      makeReq({
        text: "BUG: x sender broken after deploy",
        triggerBugToFix: true,
      }) as never,
      undefined as never,
    );
    expect(res.status).toBe(200);
    expect(bugToFixMock).toHaveBeenCalledTimes(1);
  });

  test("authed AND triggerBugToFix:true but text NOT bug-shaped → bugToFix skipped", async () => {
    kgAdd.mockClear();
    auditRecord.mockClear();
    bugToFixMock.mockClear();
    requireRouteAuthMock = mock(() => ({ ok: true as const }));
    const { POST } = await import("@/app/api/capture/route");
    const res = await POST(
      makeReq({ text: "all good here", triggerBugToFix: true }) as never,
      undefined as never,
    );
    expect(res.status).toBe(200);
    expect(bugToFixMock).toHaveBeenCalledTimes(0);
  });
});
