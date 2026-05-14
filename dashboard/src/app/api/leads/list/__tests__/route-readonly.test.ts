// BUG_AUDIT #058 — GET /api/leads/list previously called
// db.recoverStaleSending() before listing leads. That meant polling,
// prefetching, and local-trusted-mode GETs all silently mutated the
// `sending` rows back to `pending`. Read endpoints must be pure reads.
//
// We mock openLeadsDb to expose a `recoverStaleSending` mock; after
// hitting GET we assert it was NEVER called.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

const recoverStaleSending = mock(() => 0);
const listLeads = mock(() => [] as unknown[]);
const close = mock(() => undefined);

mock.module("@/lib/leads/db", () => ({
  openLeadsDb: () => ({
    close,
    listLeads,
    recoverStaleSending,
  }),
}));

mock.module("@/lib/env", () => ({
  env: {
    HOME: "/tmp/openclaw-leadslist-readonly",
    PORT: 3000,
  },
  getOpenclawToken: () => process.env.OPENCLAW_TOKEN ?? "",
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("GET /api/leads/list — BUG_AUDIT #058 must be read-only", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    recoverStaleSending.mockClear();
    listLeads.mockClear();
    close.mockClear();
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("GET does NOT call db.recoverStaleSending() (read endpoint stays pure)", async () => {
    const { GET } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/leads/list", {
      method: "GET",
      headers: {
        authorization: "Bearer test-token-for-route-tests-12345",
      },
    });
    const res = await GET(req, undefined as never);
    expect(res.status).toBe(200);
    expect(recoverStaleSending).not.toHaveBeenCalled();
    expect(listLeads).toHaveBeenCalledTimes(1);
  });

  test("response body has no recoveredStaleSending field", async () => {
    const { GET } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/leads/list", {
      method: "GET",
      headers: {
        authorization: "Bearer test-token-for-route-tests-12345",
      },
    });
    const res = await GET(req, undefined as never);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect("recoveredStaleSending" in body).toBe(false);
  });
});
