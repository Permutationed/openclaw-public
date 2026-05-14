import { describe, test, expect, mock } from "bun:test";
import { requireRouteAuth as _realRequireRouteAuth } from "@/lib/route-auth";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(process.cwd(), "src/app/api/reconciliation/sources/route.ts"),
  "utf8",
);

describe("reconciliation/sources/route source guards", () => {
  test("imports withRouteAuth", () => {
    expect(SRC).toMatch(/import\s*{[^}]*withRouteAuth[^}]*}\s*from\s*"@\/lib\/route-auth"/);
  });

  test("exports GET wrapped in withRouteAuth", () => {
    expect(SRC).toMatch(/export\s+const\s+GET\s*=\s*withRouteAuth\s*\(/);
  });

  test("returns granola, email, hyper fields", () => {
    expect(SRC).toMatch(/granola/);
    expect(SRC).toMatch(/email/);
    expect(SRC).toMatch(/hyper/);
  });

  test("uses claudeBinProbe from probes", () => {
    expect(SRC).toMatch(/claudeBinProbe/);
  });

  test("uses leadsLast24hCount from probes", () => {
    expect(SRC).toMatch(/leadsLast24hCount/);
  });
});

describe("reconciliation/sources/route handler invocation", () => {
  mock.module("@/lib/reconciliation/probes", () => ({
    granolaProbe: mock(async () => true),
    granolaTranscriptsCountLast24h: mock(async () => 2),
    claudeBinProbe: mock(async () => true),
    leadsLast24hCount: mock(async () => 7),
  }));
  mock.module("@/lib/route-auth", () => ({
    requireRouteAuth: _realRequireRouteAuth,
    withRouteAuth: <TCtx>(handler: (req: Request, ctx: TCtx) => Promise<Response>) =>
      async (req: Request, ctx: TCtx) => handler(req, ctx),
  }));

  test("GET returns correct shape with all probes ok", async () => {
    const { GET } = await import("@/app/api/reconciliation/sources/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/sources");
    const res = await GET(req as never, undefined as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.granola).toMatchObject({ ok: true, transcriptsLast24h: 2 });
    expect(body.email).toMatchObject({ ok: true, leadsLast24h: 7 });
    expect(body.hyper).toMatchObject({ ok: true });
  });

  test("response always includes granola, email, hyper keys", async () => {
    const { GET } = await import("@/app/api/reconciliation/sources/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/sources");
    const res = await GET(req as never, undefined as never);
    const body = await res.json();
    expect("granola" in body).toBe(true);
    expect("email" in body).toBe(true);
    expect("hyper" in body).toBe(true);
  });
});
