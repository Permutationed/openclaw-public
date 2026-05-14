import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

let kgFails = false;
let auditFails = false;
let appendFails = false;

const kgAddMock = mock(async () => {
  if (kgFails) throw new Error("kg down");
});
mock.module("@/lib/mem0", () => ({
  getKG: () => ({ add: kgAddMock }),
}));

const auditRecordMock = mock(() => {
  if (auditFails) throw new Error("audit down");
});
mock.module("@/lib/audit-log", () => ({
  getAudit: () => ({ record: auditRecordMock }),
}));

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

const appendEventMock = mock(() => {
  if (appendFails) throw new Error("events down");
});
mock.module("@/server/audit", () => ({
  appendEvent: appendEventMock,
}));

mock.module("@/lib/flows/bug-to-fix", () => ({
  bugToFix: async () => {},
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

function makeReq(body: unknown, opts: { auth?: boolean } = {}): Request {
  const headers: Record<string, string> = {
    origin: "http://127.0.0.1:3000",
    "content-type": "application/json",
  };
  if (opts.auth !== false) {
    headers.authorization = "Bearer test-token-for-route-tests-12345";
  }
  return new Request("http://127.0.0.1:3000/api/capture", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("API /api/capture — A#10 surface store failures", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    kgFails = false;
    auditFails = false;
    appendFails = false;
    kgAddMock.mockClear();
    auditRecordMock.mockClear();
    appendEventMock.mockClear();
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("A#10 200 ok:true when all stores succeed", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq({ text: "hello world" }), undefined);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; stores: Record<string, boolean> };
    expect(body.ok).toBe(true);
    expect(body.stores).toEqual({ kg: true, audit: true, events: true });
  });

  test("A#10 502 ok:false when ALL stores fail", async () => {
    kgFails = true;
    auditFails = true;
    appendFails = true;
    const { POST } = await import("../route");
    const res = await POST(makeReq({ text: "hello world" }), undefined);
    expect(res.status).toBe(502);
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/all stores failed/i);
  });

  test("A#10 207 ok:false when some stores fail (partial)", async () => {
    kgFails = true;
    const { POST } = await import("../route");
    const res = await POST(makeReq({ text: "hello world" }), undefined);
    expect(res.status).toBe(207);
    const body = (await res.json()) as { ok: boolean; failedStores?: string[] };
    expect(body.ok).toBe(false);
    expect(body.failedStores).toContain("kg");
  });

  test("400 when text empty", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq({ text: "   " }), undefined);
    expect(res.status).toBe(400);
  });

  test("401 without bearer", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq({ text: "x" }, { auth: false }), undefined);
    expect(res.status).toBe(401);
  });
});
