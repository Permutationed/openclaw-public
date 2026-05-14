import { describe, test, expect, mock } from "bun:test";
import { requireRouteAuth as _realRequireRouteAuth } from "@/lib/route-auth";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(process.cwd(), "src/app/api/reconciliation/audit/route.ts"),
  "utf8",
);

describe("reconciliation/audit/route source guards", () => {
  test("imports withRouteAuth", () => {
    expect(SRC).toMatch(/import\s*{[^}]*withRouteAuth[^}]*}\s*from\s*"@\/lib\/route-auth"/);
  });

  test("exports GET wrapped in withRouteAuth", () => {
    expect(SRC).toMatch(/export\s+const\s+GET\s*=\s*withRouteAuth\s*\(/);
  });

  test("filters to reconciliation action types", () => {
    expect(SRC).toMatch(/reconciliation-correct/);
    expect(SRC).toMatch(/reconciliation-answer/);
    expect(SRC).toMatch(/reconciliation-error/);
  });

  test("respects ?limit= query param with max 200", () => {
    expect(SRC).toMatch(/limit/);
    expect(SRC).toMatch(/200/);
  });
});

describe("reconciliation/audit/route handler invocation", () => {
  // @/lib/audit-log unit tests use source guards only (no direct imports), so
  // mocking it here is safe.
  mock.module("@/lib/audit-log", () => ({
    getAudit: () => ({
      recent: (limit: number) => [
        {
          id: "r1",
          sessionId: "reconciliation-cycle",
          parentId: null,
          timestamp: "2026-05-04T10:00:00.000Z",
          actor: "daemon",
          actionType: "reconciliation-correct",
          text: "corrected foo",
          raw: { memoryRef: "foo" },
        },
        {
          id: "r2",
          sessionId: "other-session",
          parentId: null,
          timestamp: "2026-05-04T09:00:00.000Z",
          actor: "user",
          actionType: "chat-message",
          text: "hello",
          raw: {},
        },
        {
          id: "r3",
          sessionId: "reconciliation-cycle",
          parentId: null,
          timestamp: "2026-05-04T08:00:00.000Z",
          actor: "daemon",
          actionType: "reconciliation-error",
          text: "something failed",
          raw: { error: "oops" },
        },
      ].slice(0, limit),
    }),
  }));
  mock.module("@/lib/route-auth", () => ({
    requireRouteAuth: _realRequireRouteAuth,
    withRouteAuth: <TCtx>(handler: (req: Request, ctx: TCtx) => Promise<Response>) =>
      async (req: Request, ctx: TCtx) => handler(req, ctx),
  }));

  test("GET returns ok:true with only reconciliation action types", async () => {
    const { GET } = await import("@/app/api/reconciliation/audit/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/audit");
    const res = await GET(req as never, undefined as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(Array.isArray(body.events)).toBe(true);
    for (const e of body.events) {
      expect(["reconciliation-correct", "reconciliation-answer", "reconciliation-error"]).toContain(e.actionType);
    }
    const types = body.events.map((e: { actionType: string }) => e.actionType);
    expect(types).not.toContain("chat-message");
  });

  test("events have required shape: id, ts, actor, actionType, text, raw", async () => {
    const { GET } = await import("@/app/api/reconciliation/audit/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/audit");
    const res = await GET(req as never, undefined as never);
    const body = await res.json();
    if (body.events.length > 0) {
      const e = body.events[0];
      expect(e).toHaveProperty("id");
      expect(e).toHaveProperty("ts");
      expect(e).toHaveProperty("actor");
      expect(e).toHaveProperty("actionType");
      expect(e).toHaveProperty("text");
      expect(e).toHaveProperty("raw");
    }
  });

  test("?limit=1 caps events to 1", async () => {
    const { GET } = await import("@/app/api/reconciliation/audit/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/audit?limit=1");
    const res = await GET(req as never, undefined as never);
    const body = await res.json();
    expect(body.events.length).toBeLessThanOrEqual(1);
  });

  test("?limit=abc returns 400", async () => {
    const { GET } = await import("@/app/api/reconciliation/audit/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/audit?limit=abc");
    const res = await GET(req as never, undefined as never);
    expect(res.status).toBe(400);
  });
});
