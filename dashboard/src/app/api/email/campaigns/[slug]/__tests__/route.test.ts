import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

interface CampaignDetail {
  slug: string;
  name: string;
  status: string;
  createdAt: string;
  lastActivityAt: string;
  fromAccount: string;
  sent: number;
  replied: number;
  replyRatePct: number;
  aiDescription: string;
  template: { subject: string; body: string };
  sendMode: { kind: string; at?: string };
  roster: Array<{ name: string; email: string; extras: Record<string, string> }>;
  researched: Array<unknown>;
  sentEntries: Array<unknown>;
  replies: Array<unknown>;
}

let getImpl: (slug: string) => Promise<CampaignDetail | null>;
let runImpl: (slug: string, sendMode?: { kind: string; at?: string }) => Promise<unknown>;
let pauseImpl: (slug: string) => Promise<void>;
let resumeImpl: (slug: string) => Promise<void>;
let deleteImpl: (slug: string) => Promise<void>;

const getMock = mock((slug: string, _deps?: unknown) => getImpl(slug));
const runMock = mock((slug: string, sendMode?: { kind: string; at?: string }) =>
  runImpl(slug, sendMode),
);
const pauseMock = mock((slug: string) => pauseImpl(slug));
const resumeMock = mock((slug: string) => resumeImpl(slug));
const deleteMock = mock((slug: string) => deleteImpl(slug));

mock.module("@/lib/email/campaigns", () => ({
  getCampaign: getMock,
  runCampaign: runMock,
  pauseCampaign: pauseMock,
  resumeCampaign: resumeMock,
  deleteCampaign: deleteMock,
  // Stubs in case the other route's tests run in the same process and reach
  // through this module replacement.
  listCampaigns: async () => [],
  createCampaign: async () => ({ slug: "demo" }),
  // The route imports `assertSafeSlug` to reject path-traversal slugs and
  // `campaignDir` (in sibling routes); mirror the production behavior so
  // mocked-out tests don't trip the import-time export check.
  assertSafeSlug: (s: string) => {
    if (typeof s !== "string" || !s) throw new Error("slug required");
    if (!/^[a-z0-9][a-z0-9-]*$/.test(s)) {
      throw new Error("slug contains illegal characters");
    }
  },
  campaignDir: (s: string) => `/tmp/test/${s}`,
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

const fakeDetail: CampaignDetail = {
  slug: "demo",
  name: "Demo",
  status: "active",
  createdAt: "2026-05-01T00:00:00.000Z",
  lastActivityAt: "2026-05-04T12:00:00.000Z",
  fromAccount: "x@y.z",
  sent: 0,
  replied: 0,
  replyRatePct: 0,
  aiDescription: "About demo.",
  template: { subject: "Hi", body: "Body" },
  sendMode: { kind: "now" },
  roster: [],
  researched: [],
  sentEntries: [],
  replies: [],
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
  return new Request(`http://127.0.0.1:3000/api/email/campaigns/${opts.slug ?? "demo"}`, {
    method: opts.method ?? "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function makeCtx(slug = "demo"): { params: Promise<{ slug: string }> } {
  return { params: Promise.resolve({ slug }) };
}

describe("API /api/email/campaigns/[slug]", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    getMock.mockClear();
    runMock.mockClear();
    pauseMock.mockClear();
    resumeMock.mockClear();
    deleteMock.mockClear();
    getImpl = async () => fakeDetail;
    runImpl = async () => ({ status: "sent", sent: 0, failed: 0 });
    pauseImpl = async () => {};
    resumeImpl = async () => {};
    deleteImpl = async () => {};
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  describe("GET", () => {
    test("200 returns CampaignDetail", async () => {
      const { GET } = await import("../route");
      const req = new Request("http://127.0.0.1:3000/api/email/campaigns/demo", {
        method: "GET",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      });
      const res = await GET(req, makeCtx("demo") as never);
      expect(res.status).toBe(200);
      const body = (await res.json()) as CampaignDetail;
      expect(body.slug).toBe("demo");
      expect(getMock).toHaveBeenCalledTimes(1);
    });

    test("404 when not found", async () => {
      getImpl = async () => null;
      const { GET } = await import("../route");
      const req = new Request("http://127.0.0.1:3000/api/email/campaigns/missing", {
        method: "GET",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      });
      const res = await GET(req, makeCtx("missing") as never);
      expect(res.status).toBe(404);
    });

    // A#2: GET detail must pass a cache-only invoke deps so getCampaign
    // can't trigger Bedrock summary generation when the cache is missing.
    test("A#2 GET passes deps.invoke that throws (cache-only)", async () => {
      const { GET } = await import("../route");
      const req = new Request("http://127.0.0.1:3000/api/email/campaigns/demo", {
        method: "GET",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      });
      await GET(req, makeCtx("demo") as never);
      expect(getMock).toHaveBeenCalledTimes(1);
      const depsArg = getMock.mock.calls[0]?.[1] as
        | { invoke?: () => Promise<unknown> }
        | undefined;
      expect(depsArg).toBeDefined();
      expect(typeof depsArg?.invoke).toBe("function");
      let threw = false;
      try {
        await depsArg!.invoke!();
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    });
  });

  describe("POST action=start", () => {
    test("200 invokes runCampaign with optional sendMode", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        makeReq({ action: "start", sendMode: { kind: "now" } }),
        makeCtx("demo") as never,
      );
      expect(res.status).toBe(200);
      expect(runMock).toHaveBeenCalledTimes(1);
      const args = runMock.mock.calls[0];
      expect(args?.[0]).toBe("demo");
      expect(args?.[1]).toEqual({ kind: "now" });
    });

    test("404 when slug missing", async () => {
      getImpl = async () => null;
      const { POST } = await import("../route");
      const res = await POST(
        makeReq({ action: "start" }),
        makeCtx("nope") as never,
      );
      expect(res.status).toBe(404);
      expect(runMock).toHaveBeenCalledTimes(0);
    });

    test("scheduled sendMode forwarded to runCampaign", async () => {
      const { POST } = await import("../route");
      // BUG_AUDIT #011 added a future + <90d horizon check on `at`. Use a
      // ~7d future ISO so this test stays clock-relative and doesn't drift
      // into the rejected past or beyond-horizon ranges as time passes.
      const futureIso = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
      await POST(
        makeReq({
          action: "start",
          sendMode: { kind: "scheduled", at: futureIso },
        }),
        makeCtx("demo") as never,
      );
      const args = runMock.mock.calls[0];
      expect(args?.[1]).toEqual({ kind: "scheduled", at: futureIso });
    });
  });

  describe("POST action=pause / resume / delete", () => {
    test("pause invokes pauseCampaign", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        makeReq({ action: "pause" }),
        makeCtx("demo") as never,
      );
      expect(res.status).toBe(200);
      expect(pauseMock).toHaveBeenCalledTimes(1);
    });

    test("resume invokes resumeCampaign", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        makeReq({ action: "resume" }),
        makeCtx("demo") as never,
      );
      expect(res.status).toBe(200);
      expect(resumeMock).toHaveBeenCalledTimes(1);
    });

    test("delete on missing campaign returns 404 and does NOT call deleteCampaign (BUG_AUDIT #075)", async () => {
      // BUG_AUDIT #075 (rescue follow-up): the prior test asserted 200 and a
      // deleteCampaign call for a missing campaign — but the audit says
      // deletes on missing campaigns should 404, not silently succeed.
      // Update the contract to match the fix.
      getImpl = async () => null;
      const { POST } = await import("../route");
      const res = await POST(
        makeReq({ action: "delete" }),
        makeCtx("demo") as never,
      );
      expect(res.status).toBe(404);
      expect(deleteMock).not.toHaveBeenCalled();
    });
  });

  describe("POST validation", () => {
    test("400 unknown action", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        makeReq({ action: "fly-to-mars" }),
        makeCtx("demo") as never,
      );
      expect(res.status).toBe(400);
      expect(runMock).toHaveBeenCalledTimes(0);
    });

    test("400 malformed JSON", async () => {
      const { POST } = await import("../route");
      const req = new Request("http://127.0.0.1:3000/api/email/campaigns/demo", {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
          "content-type": "application/json",
        },
        body: "not-json",
      });
      const res = await POST(req, makeCtx("demo") as never);
      expect(res.status).toBe(400);
    });

    test("401 without bearer", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        makeReq({ action: "pause" }, { auth: false }),
        makeCtx("demo") as never,
      );
      expect(res.status).toBe(401);
      expect(pauseMock).toHaveBeenCalledTimes(0);
    });
  });
});
