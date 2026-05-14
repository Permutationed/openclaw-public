/**
 * BUG_AUDIT #093 — Qdrant health timeout leak
 *
 * When fetch throws immediately (e.g. ECONNREFUSED), the setTimeout started by
 * checkQdrant must be cleared via clearTimeout so it does not fire on a settled
 * promise. This test verifies that clearTimeout is called even on fetch error.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

// ── Mock heavy server-side modules that cannot load in test env ──────────────

import { mock } from "bun:test";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/gateway", () => ({
  gatewayHealth: async () => ({ ok: true }),
}));

mock.module("@/lib/audit-log", () => ({
  getAudit: () => ({}),
}));

mock.module("@/server/audit", () => ({
  appendEvent: () => {},
}));

mock.module("@/lib/gbrain", () => ({
  spawnGbrain: async () => ({ code: 0, stdout: '{"status":"ok","healthScore":100}' }),
  parseDoctor: (_s: string) => ({ status: "ok", healthScore: 100 }),
}));

mock.module("@/lib/audit-guard", () => ({
  shouldAuditHealth: () => false,
}));

// ── Helpers ──────────────────────────────────────────────────────────────────

const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;
const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const originalFetch = globalThis.fetch;

function makeAuthReq(): Request {
  return new Request("http://127.0.0.1:3000/api/health", {
    method: "GET",
    headers: {
      origin: "http://127.0.0.1:3000",
      authorization: "Bearer test-token-health-093",
    },
  });
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("GET /api/health — BUG_AUDIT #093 Qdrant timeout cleanup", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-health-093";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
  });

  test("clears the Qdrant probe setTimeout even when fetch throws immediately", async () => {
    // Track clearTimeout calls so we can assert the timer is cleaned up.
    const clearedIds: ReturnType<typeof setTimeout>[] = [];
    const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout> | undefined) => {
      if (id !== undefined) clearedIds.push(id);
      return realClearTimeout(id as Parameters<typeof clearTimeout>[0]);
    }) as typeof clearTimeout;

    // Make fetch throw immediately to trigger the buggy code path where
    // clearTimeout is called AFTER the await (and thus skipped on throw).
    globalThis.fetch = (() =>
      Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch;

    try {
      const { GET } = await import("../route");
      const res = await GET(makeAuthReq());
      // The route should still respond (qdrant: "error" is non-fatal)
      expect(res.status).toBeOneOf([200, 503]);
      // The critical assertion: clearTimeout must have been called at least
      // once, meaning the timer started by checkQdrant was cleaned up.
      expect(clearedIds.length).toBeGreaterThanOrEqual(1);
    } finally {
      globalThis.clearTimeout = realClearTimeout as typeof clearTimeout;
    }
  });

  test("returns auth failure for rejected cookie requests instead of public liveness", async () => {
    process.env.OPENCLAW_LOCAL_TRUSTED = "true";
    const ds = await import("@/lib/dashboard-session");
    const cookie = `${ds.SESSION_COOKIE_NAME}=${ds.computeSessionToken({
      scope: ds.SESSION_SCOPE_RO,
    })}`;
    const req = new Request("http://127.0.0.1:3000/api/health", {
      method: "GET",
      headers: { cookie },
    });

    const { GET } = await import("../route");
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(401);
    expect(body).toEqual({ error: "auth required (Origin or bearer token)" });
  });

  test("keeps unauthenticated monitor probes on the liveness-only response", async () => {
    const { GET } = await import("../route");
    const res = await GET(new Request("http://127.0.0.1:3000/api/health"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ alive: true, scope: "liveness-only" });
  });
});
