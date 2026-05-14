import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

// Boot stub so we don't actually boot the dashboard.
mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

// Stub the sender runtime/state pieces — we only care about the slug
// validation behavior here.
const getStatusMock = mock(() => ({
  slug: "demo",
  state: "idle",
  perDay: 0,
  jitterMinutes: 0,
  quietHoursLocal: "22-7",
  dryRun: false,
  connectOnly: true,
  paceMode: "burst",
  burstTotal: 0,
  burstWindowMinutes: 0,
  startedAt: null,
  lastTickAt: null,
  nextTickAt: null,
  sentInRun: 0,
  errorsInRun: 0,
  lastError: null,
  lastResult: null,
  cooldownUntil: null,
  cooldownReason: null,
}));
mock.module("@/lib/linkedin-bot/runner", () => ({
  getStatus: getStatusMock,
  stopDrip: () => getStatusMock(),
}));

mock.module("@/lib/linkedin-bot/sender-state", () => ({
  isProcessAlive: () => false,
  readSenderLockPid: () => null,
  readSenderStatus: async () => null,
  writeSenderStatus: async () => {},
}));

mock.module("@/lib/linkedin-bot/cooldown", () => ({
  evaluateCooldown: async () => ({ active: false }),
}));

mock.module("@/lib/campaigns/targets", () => ({
  readTargets: async () => ({ rows: [] }),
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

function makeReq(
  body: unknown,
  opts: { auth?: boolean; method?: string; slug?: string } = {},
): Request {
  const headers: Record<string, string> = {
    origin: "http://127.0.0.1:3000",
    "content-type": "application/json",
  };
  if (opts.auth !== false) {
    headers.authorization = "Bearer test-token-for-route-tests-12345";
  }
  return new Request(
    `http://127.0.0.1:3000/api/linkedin/campaigns/${opts.slug ?? "demo"}/sender`,
    {
      method: opts.method ?? "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
}

function makeCtx(slug: string): { params: Promise<{ slug: string }> } {
  return { params: Promise.resolve({ slug }) };
}

describe("API /api/linkedin/campaigns/[slug]/sender — A#9 strict slug", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("A#9 GET 400 on slug with illegal chars", async () => {
    const { GET } = await import("../route");
    const req = new Request(
      "http://127.0.0.1:3000/api/linkedin/campaigns/sales!!!/sender",
      {
        method: "GET",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      },
    );
    const res = await GET(req, makeCtx("sales!!!") as never);
    expect(res.status).toBe(400);
  });

  test("A#9 POST 400 on slug with illegal chars (does NOT alias to 'sales')", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ confirmed: true }, { slug: "sales!!!" }),
      makeCtx("sales!!!") as never,
    );
    expect(res.status).toBe(400);
  });

  test("A#9 GET 400 on path traversal slug", async () => {
    const { GET } = await import("../route");
    const req = new Request(
      "http://127.0.0.1:3000/api/linkedin/campaigns/..%2F..%2Fadmin/sender",
      {
        method: "GET",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      },
    );
    const res = await GET(req, makeCtx("../../admin") as never);
    expect(res.status).toBe(400);
  });

  test("A#9 GET 200 on valid slug", async () => {
    const { GET } = await import("../route");
    const req = new Request(
      "http://127.0.0.1:3000/api/linkedin/campaigns/sales/sender",
      {
        method: "GET",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      },
    );
    const res = await GET(req, makeCtx("sales") as never);
    expect(res.status).toBe(200);
  });

  test("A#9 GET 400 on slug starting with hyphen", async () => {
    const { GET } = await import("../route");
    const req = new Request(
      "http://127.0.0.1:3000/api/linkedin/campaigns/-bad/sender",
      {
        method: "GET",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      },
    );
    const res = await GET(req, makeCtx("-bad") as never);
    expect(res.status).toBe(400);
  });
});
