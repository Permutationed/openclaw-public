import { describe, test, expect, mock, afterAll } from "bun:test";
import { requireRouteAuth as _realRequireRouteAuth } from "@/lib/route-auth";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const _tmpDir = mkdtempSync(join(tmpdir(), "reconciliation-pause-route-"));
process.env.RECONCILIATION_STATE_PATH = join(_tmpDir, "state.json");
afterAll(() => {
  delete process.env.RECONCILIATION_STATE_PATH;
  try { rmSync(_tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const SRC = readFileSync(
  join(process.cwd(), "src/app/api/reconciliation/pause/route.ts"),
  "utf8",
);

describe("reconciliation/pause/route source guards", () => {
  test("imports withRouteAuth", () => {
    expect(SRC).toMatch(/import\s*{[^}]*withRouteAuth[^}]*}\s*from\s*"@\/lib\/route-auth"/);
  });

  test("exports GET wrapped in withRouteAuth", () => {
    expect(SRC).toMatch(/export\s+const\s+GET\s*=\s*withRouteAuth\s*\(/);
  });

  test("exports POST wrapped in withRouteAuth", () => {
    expect(SRC).toMatch(/export\s+const\s+POST\s*=\s*withRouteAuth\s*\(/);
  });

  test("validates enabled is boolean", () => {
    expect(SRC).toMatch(/typeof.*enabled.*!==.*"boolean"/);
    expect(SRC).toMatch(/status:\s*400/);
  });

  test("writes updated state back via writeState", () => {
    expect(SRC).toMatch(/writeState/);
  });
});

describe("reconciliation/pause/route handler invocation", () => {
  mock.module("@/lib/route-auth", () => ({
    requireRouteAuth: _realRequireRouteAuth,
    withRouteAuth: <TCtx>(handler: (req: Request, ctx: TCtx) => Promise<Response>) =>
      async (req: Request, ctx: TCtx) => handler(req, ctx),
  }));

  test("GET returns 200 with { enabled: boolean }", async () => {
    const { GET } = await import("@/app/api/reconciliation/pause/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/pause");
    const res = await GET(req as never, undefined as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.enabled).toBe("boolean");
  });

  test("POST with { enabled: false } returns { ok: true, enabled: false }", async () => {
    const { POST } = await import("@/app/api/reconciliation/pause/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/pause", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    const res = await POST(req as never, undefined as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, enabled: false });
  });

  test("POST with { enabled: true } returns { ok: true, enabled: true }", async () => {
    const { POST } = await import("@/app/api/reconciliation/pause/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/pause", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    const res = await POST(req as never, undefined as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, enabled: true });
  });

  test("POST with missing enabled field returns 400", async () => {
    const { POST } = await import("@/app/api/reconciliation/pause/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/pause", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ foo: "bar" }),
    });
    const res = await POST(req as never, undefined as never);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });

  test("POST with enabled=string returns 400", async () => {
    const { POST } = await import("@/app/api/reconciliation/pause/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/pause", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: "yes" }),
    });
    const res = await POST(req as never, undefined as never);
    expect(res.status).toBe(400);
  });

  test("POST with invalid JSON body returns 400", async () => {
    const { POST } = await import("@/app/api/reconciliation/pause/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/pause", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json {{{",
    });
    const res = await POST(req as never, undefined as never);
    expect(res.status).toBe(400);
  });
});
