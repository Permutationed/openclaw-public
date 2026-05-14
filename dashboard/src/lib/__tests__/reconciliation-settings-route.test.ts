import { describe, test, expect, mock, afterAll } from "bun:test";
import { requireRouteAuth as _realRequireRouteAuth } from "@/lib/route-auth";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Redirect HOME to a temp dir BEFORE any module that captures env.HOME loads.
// settings.ts derives defaultSettingsPath() from env.HOME; without this, route
// POST tests would write to ~/.openclaw/dashboard/settings/reconciliation.json
// and pollute the real config.
const _tmpDir = mkdtempSync(join(tmpdir(), "reconciliation-settings-route-"));
process.env.RECONCILIATION_SETTINGS_PATH = join(_tmpDir, "reconciliation.json");
afterAll(() => {
  delete process.env.RECONCILIATION_SETTINGS_PATH;
  try { rmSync(_tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const SRC = readFileSync(
  join(process.cwd(), "src/app/api/reconciliation/settings/route.ts"),
  "utf8",
);

describe("reconciliation/settings/route source guards", () => {
  test("imports withRouteAuth", () => {
    expect(SRC).toMatch(/import\s*{[^}]*withRouteAuth[^}]*}\s*from\s*"@\/lib\/route-auth"/);
  });

  test("exports GET wrapped in withRouteAuth", () => {
    expect(SRC).toMatch(/export\s+const\s+GET\s*=\s*withRouteAuth\s*\(/);
  });

  test("exports POST wrapped in withRouteAuth", () => {
    expect(SRC).toMatch(/export\s+const\s+POST\s*=\s*withRouteAuth\s*\(/);
  });

  test("validates cycleIntervalMinutes range 1..1440", () => {
    expect(SRC).toMatch(/cycleIntervalMinutes/);
    expect(SRC).toMatch(/1440/);
  });

  test("validates autoCorrectConfidenceThreshold range 0..1", () => {
    expect(SRC).toMatch(/autoCorrectConfidenceThreshold/);
  });

  test("returns 400 on validation failure", () => {
    expect(SRC).toMatch(/status:\s*400/);
    expect(SRC).toMatch(/ok:\s*false/);
  });
});

// Handler invocation tests use only @/lib/route-auth mock (safe).
describe("reconciliation/settings/route handler invocation", () => {
  mock.module("@/lib/route-auth", () => ({
    requireRouteAuth: _realRequireRouteAuth,
    withRouteAuth: <TCtx>(handler: (req: Request, ctx: TCtx) => Promise<Response>) =>
      async (req: Request, ctx: TCtx) => handler(req, ctx),
  }));

  test("GET returns 200 with settings shape", async () => {
    const { GET } = await import("@/app/api/reconciliation/settings/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/settings");
    const res = await GET(req as never, undefined as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.cycleIntervalMinutes).toBe("number");
    expect(typeof body.maxAutoCorrectsPerCycle).toBe("number");
    expect(typeof body.maxAutoCorrectsPerDay).toBe("number");
    expect(typeof body.autoCorrectConfidenceThreshold).toBe("number");
    expect(typeof body.emailDigestMinConfidence).toBe("number");
  });

  test("POST with valid cycleIntervalMinutes returns 200 with { ok: true, settings }", async () => {
    const { POST } = await import("@/app/api/reconciliation/settings/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cycleIntervalMinutes: 30 }),
    });
    const res = await POST(req as never, undefined as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.settings).toBeDefined();
    expect(typeof body.settings.cycleIntervalMinutes).toBe("number");
  });

  test("POST with cycleIntervalMinutes=0 returns 400", async () => {
    const { POST } = await import("@/app/api/reconciliation/settings/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cycleIntervalMinutes: 0 }),
    });
    const res = await POST(req as never, undefined as never);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(typeof body.error).toBe("string");
  });

  test("POST with cycleIntervalMinutes=1441 returns 400", async () => {
    const { POST } = await import("@/app/api/reconciliation/settings/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cycleIntervalMinutes: 1441 }),
    });
    const res = await POST(req as never, undefined as never);
    expect(res.status).toBe(400);
  });

  test("POST with autoCorrectConfidenceThreshold=1.5 returns 400", async () => {
    const { POST } = await import("@/app/api/reconciliation/settings/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoCorrectConfidenceThreshold: 1.5 }),
    });
    const res = await POST(req as never, undefined as never);
    expect(res.status).toBe(400);
  });

  test("POST with maxAutoCorrectsPerCycle=-1 returns 400", async () => {
    const { POST } = await import("@/app/api/reconciliation/settings/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ maxAutoCorrectsPerCycle: -1 }),
    });
    const res = await POST(req as never, undefined as never);
    expect(res.status).toBe(400);
  });

  test("POST with invalid JSON body returns 400", async () => {
    const { POST } = await import("@/app/api/reconciliation/settings/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "bad json {{{",
    });
    const res = await POST(req as never, undefined as never);
    expect(res.status).toBe(400);
  });

  test("POST with array body returns 400", async () => {
    const { POST } = await import("@/app/api/reconciliation/settings/route");
    const req = new Request("http://127.0.0.1/api/reconciliation/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([{ cycleIntervalMinutes: 10 }]),
    });
    const res = await POST(req as never, undefined as never);
    expect(res.status).toBe(400);
  });
});
