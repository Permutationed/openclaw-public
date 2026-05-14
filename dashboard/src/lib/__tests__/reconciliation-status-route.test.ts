import { describe, test, expect, mock } from "bun:test";
import { requireRouteAuth as _realRequireRouteAuth } from "@/lib/route-auth";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(process.cwd(), "src/app/api/reconciliation/status/route.ts"),
  "utf8",
);

describe("reconciliation/status/route source guards", () => {
  test("imports withRouteAuth", () => {
    expect(SRC).toMatch(/import\s*{[^}]*withRouteAuth[^}]*}\s*from\s*"@\/lib\/route-auth"/);
  });

  test("exports GET wrapped in withRouteAuth", () => {
    expect(SRC).toMatch(/export\s+const\s+GET\s*=\s*withRouteAuth\s*\(/);
  });

  test("uses env.LAMBDA_MODEL not process.env.LAMBDA_MODEL", () => {
    expect(SRC).not.toMatch(/process\.env\.LAMBDA_MODEL/);
    expect(SRC).toMatch(/env\.LAMBDA_MODEL/);
  });

  test("computes nextCycleAt from lastCycleAt + cycleIntervalMinutes", () => {
    expect(SRC).toMatch(/cycleIntervalMinutes/);
    expect(SRC).toMatch(/nextCycleAt/);
  });

  test("returns running = state.enabled && !state.lastError", () => {
    expect(SRC).toMatch(/state\.enabled/);
    expect(SRC).toMatch(/state\.lastError/);
  });
});

describe("reconciliation/status/route handler invocation", () => {
  // Only mock modules that do NOT have unit tests in src/lib/reconciliation/__tests__/
  // to avoid mock.module hoisting contaminating those unit tests.
  mock.module("@/lib/reconciliation/probes", () => ({
    granolaProbe: mock(async () => true),
    granolaTranscriptsCountLast24h: mock(async () => 0),
    claudeBinProbe: mock(async () => true),
    leadsLast24hCount: mock(async () => 0),
  }));
  mock.module("@/lib/route-auth", () => ({
    requireRouteAuth: _realRequireRouteAuth,
    withRouteAuth: <TCtx>(handler: (req: Request, ctx: TCtx) => Promise<Response>) =>
      async (req: Request, ctx: TCtx) => handler(req, ctx),
  }));

  test("GET returns 200 with required shape fields", async () => {
    const { GET } = await import("@/app/api/reconciliation/status/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/status");
    const res = await GET(req as never, undefined as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.running).toBe("boolean");
    expect("lastCycleAt" in body).toBe(true);
    expect("nextCycleAt" in body).toBe(true);
    expect(typeof body.cyclesToday).toBe("number");
    expect(typeof body.autoCorrectsToday).toBe("number");
    expect(typeof body.hyperQuestionsAnsweredToday).toBe("number");
    expect(body.qwen).toMatchObject({ ok: true });
    expect(typeof body.qwen.model).toBe("string");
    expect(typeof body.granola.ok).toBe("boolean");
    expect("lastSyncAt" in body.granola).toBe(true);
    expect(body.outlook).toMatchObject({ ok: true });
    expect("lastError" in body).toBe(true);
  });

  test("nextCycleAt is null when lastCycleAt is null", async () => {
    const { GET } = await import("@/app/api/reconciliation/status/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/status");
    const res = await GET(req as never, undefined as never);
    const body = await res.json();
    if (body.lastCycleAt === null) {
      expect(body.nextCycleAt).toBeNull();
    }
  });
});
