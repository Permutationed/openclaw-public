// BUG_AUDIT #011: /api/email/campaigns/[slug] action=start with
// sendMode.kind="scheduled" must validate `at` strictly — ISO-parseable,
// in the future, within a 90-day horizon. Past dates and gibberish like
// "tomorrow" previously passed straight through to runCampaign.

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

const getMock = mock((slug: string, _deps?: unknown) => getImpl(slug));
const runMock = mock((slug: string, sendMode?: { kind: string; at?: string }) =>
  runImpl(slug, sendMode),
);

mock.module("@/lib/email/campaigns", () => ({
  getCampaign: getMock,
  runCampaign: runMock,
  pauseCampaign: async () => {},
  resumeCampaign: async () => {},
  deleteCampaign: async () => {},
  listCampaigns: async () => [],
  createCampaign: async () => ({ slug: "demo" }),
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

function makeReq(body: unknown): Request {
  return new Request("http://127.0.0.1:3000/api/email/campaigns/demo", {
    method: "POST",
    headers: {
      origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
      authorization: "Bearer test-token-for-route-tests-12345",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function makeCtx(slug = "demo"): { params: Promise<{ slug: string }> } {
  return { params: Promise.resolve({ slug }) };
}

describe("API /api/email/campaigns/[slug] — BUG_AUDIT #011 schedule validation", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    getMock.mockClear();
    runMock.mockClear();
    getImpl = async () => fakeDetail;
    runImpl = async () => ({ status: "scheduled", sent: 0, failed: 0 });
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("past ISO date → 400, runCampaign NOT called", async () => {
    const { POST } = await import("../route");
    const past = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const res = await POST(
      makeReq({ action: "start", sendMode: { kind: "scheduled", at: past } }),
      makeCtx("demo") as never,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("past");
    expect(runMock).toHaveBeenCalledTimes(0);
  });

  test("non-ISO string → 400, runCampaign NOT called", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({
        action: "start",
        sendMode: { kind: "scheduled", at: "tomorrow" },
      }),
      makeCtx("demo") as never,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("ISO");
    expect(runMock).toHaveBeenCalledTimes(0);
  });

  test("date >90 days in the future → 400, runCampaign NOT called", async () => {
    const { POST } = await import("../route");
    const tooFar = new Date(Date.now() + 91 * 24 * 3600 * 1000).toISOString();
    const res = await POST(
      makeReq({
        action: "start",
        sendMode: { kind: "scheduled", at: tooFar },
      }),
      makeCtx("demo") as never,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("90 days");
    expect(runMock).toHaveBeenCalledTimes(0);
  });

  test("valid ISO ~7d future → 200, runCampaign receives normalized ISO", async () => {
    const { POST } = await import("../route");
    const future = new Date(Date.now() + 7 * 24 * 3600 * 1000);
    const futureIso = future.toISOString();
    const res = await POST(
      makeReq({
        action: "start",
        sendMode: { kind: "scheduled", at: futureIso },
      }),
      makeCtx("demo") as never,
    );
    expect(res.status).toBe(200);
    expect(runMock).toHaveBeenCalledTimes(1);
    const args = runMock.mock.calls[0];
    expect(args?.[1]).toEqual({ kind: "scheduled", at: futureIso });
  });

  test("scheduled with empty `at` → 400", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ action: "start", sendMode: { kind: "scheduled", at: "" } }),
      makeCtx("demo") as never,
    );
    expect(res.status).toBe(400);
    expect(runMock).toHaveBeenCalledTimes(0);
  });
});
