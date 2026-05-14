import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

// ---------------------------------------------------------------------------
// Mocks must be installed BEFORE the route module is imported.
// ---------------------------------------------------------------------------

interface CampaignReview {
  schemaVersion: number;
  generatedAt: string;
  modelId: string;
  replyCountAtGeneration: number;
  rosterCountAtGeneration: number;
  executiveSummary: unknown;
  themes: unknown[];
  rankedResponders: unknown[];
  spotlightNonResponders: unknown[];
}

let loadImpl: (slug: string) => Promise<CampaignReview | null>;
let regenImpl: (slug: string) => Promise<CampaignReview>;

const loadMock = mock((slug: string) => loadImpl(slug));
const regenMock = mock((slug: string) => regenImpl(slug));

mock.module("@/lib/email/campaign-review", () => ({
  loadCampaignReview: loadMock,
  regenerateReview: regenMock,
}));

let getCampaignImpl: (slug: string) => Promise<unknown>;
const getCampaignMock = mock((slug: string, _deps?: unknown) =>
  getCampaignImpl(slug),
);
mock.module("@/lib/email/campaigns", () => ({
  assertSafeSlug: (s: string) => {
    if (typeof s !== "string" || !s) throw new Error("slug required");
    if (!/^[a-z0-9][a-z0-9-]*$/.test(s)) {
      throw new Error("slug contains illegal characters");
    }
  },
  getCampaign: getCampaignMock,
  campaignDir: (s: string) => `/tmp/test/${s}`,
}));

// Reset rate-limit buckets between tests so per-slug counters don't carry
// across test cases.
import { __resetRateLimitForTests } from "@/lib/rate-limit";

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

const fakeReview: CampaignReview = {
  schemaVersion: 1,
  generatedAt: "2026-05-01T00:00:00.000Z",
  modelId: "qwen-test",
  replyCountAtGeneration: 2,
  rosterCountAtGeneration: 5,
  executiveSummary: null,
  themes: [],
  rankedResponders: [],
  spotlightNonResponders: [],
};

const fakeDetail = {
  slug: "demo",
  roster: [{ name: "x", email: "x@y.z", extras: {} }],
};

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
    `http://127.0.0.1:3000/api/email/campaigns/${opts.slug ?? "demo"}/review`,
    {
      method: opts.method ?? "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
}

function makeCtx(slug = "demo"): { params: Promise<{ slug: string }> } {
  return { params: Promise.resolve({ slug }) };
}

describe("API /api/email/campaigns/[slug]/review", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    loadMock.mockClear();
    regenMock.mockClear();
    getCampaignMock.mockClear();
    loadImpl = async () => fakeReview;
    regenImpl = async () => fakeReview;
    getCampaignImpl = async () => fakeDetail;
    __resetRateLimitForTests();
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  // A#4: GET must read cache only and never call regenerateReview.
  test("A#4 GET returns cached review without regenerating", async () => {
    const { GET } = await import("../route");
    const req = new Request(
      "http://127.0.0.1:3000/api/email/campaigns/demo/review",
      {
        method: "GET",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      },
    );
    const res = await GET(req, makeCtx("demo") as never);
    expect(res.status).toBe(200);
    expect(loadMock).toHaveBeenCalledTimes(1);
    expect(regenMock).toHaveBeenCalledTimes(0);
  });

  test("A#4 GET returns 202 with degraded payload when no cache", async () => {
    loadImpl = async () => null;
    const { GET } = await import("../route");
    const req = new Request(
      "http://127.0.0.1:3000/api/email/campaigns/demo/review",
      {
        method: "GET",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      },
    );
    const res = await GET(req, makeCtx("demo") as never);
    expect(res.status).toBe(202);
    const body = (await res.json()) as { notReady: boolean };
    expect(body.notReady).toBe(true);
    expect(regenMock).toHaveBeenCalledTimes(0);
  });

  test("A#4 GET returns 404 when campaign missing", async () => {
    getCampaignImpl = async () => null;
    const { GET } = await import("../route");
    const req = new Request(
      "http://127.0.0.1:3000/api/email/campaigns/nope/review",
      {
        method: "GET",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      },
    );
    const res = await GET(req, makeCtx("nope") as never);
    expect(res.status).toBe(404);
  });

  test("A#4 GET passes cache-only invoke to getCampaign", async () => {
    const { GET } = await import("../route");
    const req = new Request(
      "http://127.0.0.1:3000/api/email/campaigns/demo/review",
      {
        method: "GET",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      },
    );
    await GET(req, makeCtx("demo") as never);
    const deps = getCampaignMock.mock.calls[0]?.[1] as
      | { invoke?: () => Promise<unknown> }
      | undefined;
    expect(typeof deps?.invoke).toBe("function");
  });

  // A#6: POST refresh is rate-limited per slug.
  test("A#6 POST refresh rate-limits per slug after burst", async () => {
    const { POST } = await import("../route");
    // limit 3 per 5 minutes — 4th call must 429.
    for (let i = 0; i < 3; i += 1) {
      const res = await POST(
        makeReq({ action: "refresh" }, { slug: "demo" }),
        makeCtx("demo") as never,
      );
      expect(res.status).toBe(200);
    }
    const res = await POST(
      makeReq({ action: "refresh" }, { slug: "demo" }),
      makeCtx("demo") as never,
    );
    expect(res.status).toBe(429);
  });

  // A#6: singleflight collapses concurrent refresh calls onto one regen.
  test("A#6 POST refresh dedupes concurrent in-flight calls (singleflight)", async () => {
    let resolveRegen: (r: CampaignReview) => void = () => {};
    const blocked = new Promise<CampaignReview>((resolve) => {
      resolveRegen = resolve;
    });
    regenImpl = async () => blocked;
    const { POST } = await import("../route");
    const a = POST(
      makeReq({ action: "refresh" }, { slug: "demo" }),
      makeCtx("demo") as never,
    );
    const b = POST(
      makeReq({ action: "refresh" }, { slug: "demo" }),
      makeCtx("demo") as never,
    );
    // Wait a tick so both tasks actually start.
    await new Promise((r) => setTimeout(r, 10));
    resolveRegen(fakeReview);
    const [resA, resB] = await Promise.all([a, b]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    // One call satisfies both requests.
    expect(regenMock).toHaveBeenCalledTimes(1);
  });

  test("POST unknown action → 400", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ action: "bogus" }),
      makeCtx("demo") as never,
    );
    expect(res.status).toBe(400);
  });

  test("POST malformed JSON → 400", async () => {
    const { POST } = await import("../route");
    const req = new Request(
      "http://127.0.0.1:3000/api/email/campaigns/demo/review",
      {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
          "content-type": "application/json",
        },
        body: "not-json",
      },
    );
    const res = await POST(req, makeCtx("demo") as never);
    expect(res.status).toBe(400);
  });

  test("401 without bearer", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ action: "refresh" }, { auth: false }),
      makeCtx("demo") as never,
    );
    expect(res.status).toBe(401);
  });
});
