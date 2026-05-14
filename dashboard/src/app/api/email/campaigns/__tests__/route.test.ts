import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

// ---------------------------------------------------------------------------
// Mocks must be installed BEFORE the route module is imported.
// ---------------------------------------------------------------------------

interface CampaignSummary {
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
}

let listImpl: () => Promise<CampaignSummary[]>;
let createImpl: (opts: unknown) => Promise<{ slug: string }>;

const listMock = mock((_deps?: unknown) => listImpl());
const createMock = mock((opts: unknown) => createImpl(opts));

// Provide stubs for all symbols both routes might import — mock.module replaces
// the whole module across the test process, so we need to expose every named
// export the [slug]/route.ts also reaches for, otherwise it hits
// "Export named 'resumeCampaign' not found" when the second test file runs.
mock.module("@/lib/email/campaigns", () => ({
  listCampaigns: listMock,
  createCampaign: createMock,
  getCampaign: async () => null,
  runCampaign: async () => ({ status: "sent", sent: 0, failed: 0 }),
  pauseCampaign: async () => {},
  resumeCampaign: async () => {},
  deleteCampaign: async () => {},
  // Mirror production behavior so tests don't trip the import-time export
  // check when sibling routes (e.g. /[slug]) are loaded under the same
  // mocked module across the test process.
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

function makeReq(
  body: unknown,
  opts: { auth?: boolean; method?: string } = {},
): Request {
  const headers: Record<string, string> = {
    origin: "http://127.0.0.1:3000",
    "content-type": "application/json",
  };
  if (opts.auth !== false) {
    headers.authorization = "Bearer test-token-for-route-tests-12345";
  }
  return new Request("http://127.0.0.1:3000/api/email/campaigns", {
    method: opts.method ?? "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const baseSummary: CampaignSummary = {
  slug: "demo",
  name: "Demo",
  status: "active",
  createdAt: "2026-05-01T00:00:00.000Z",
  lastActivityAt: "2026-05-04T12:00:00.000Z",
  fromAccount: "x@y.z",
  sent: 3,
  replied: 1,
  replyRatePct: 33.3,
  aiDescription: "Reaching out to demo prospects.",
};

describe("API /api/email/campaigns", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    listMock.mockClear();
    createMock.mockClear();
    listImpl = async () => [baseSummary];
    createImpl = async () => ({ slug: "demo" });
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  describe("GET", () => {
    test("200 returns { campaigns: [...] }", async () => {
      const { GET } = await import("../route");
      const req = new Request("http://127.0.0.1:3000/api/email/campaigns", {
        method: "GET",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      });
      const res = await GET(req, {} as never);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { campaigns: CampaignSummary[] };
      expect(body.campaigns).toHaveLength(1);
      expect(body.campaigns[0]?.slug).toBe("demo");
      expect(listMock).toHaveBeenCalledTimes(1);
    });

    // A#1: GET listing must pass a cache-only invoke deps so that
    // listCampaigns cannot trigger Bedrock summary generation on miss.
    test("A#1 GET passes deps.invoke that throws (cache-only)", async () => {
      const { GET } = await import("../route");
      const req = new Request("http://127.0.0.1:3000/api/email/campaigns", {
        method: "GET",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
        },
      });
      await GET(req, {} as never);
      expect(listMock).toHaveBeenCalledTimes(1);
      const depsArg = listMock.mock.calls[0]?.[0] as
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

    test("401 without bearer", async () => {
      const { GET } = await import("../route");
      const req = new Request("http://127.0.0.1:3000/api/email/campaigns", {
        method: "GET",
        headers: { origin: "http://127.0.0.1:3000" },
      });
      const res = await GET(req, {} as never);
      expect(res.status).toBe(401);
      expect(listMock).toHaveBeenCalledTimes(0);
    });
  });

  describe("POST", () => {
    test("201 with { slug } on success", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        makeReq({
          name: "New One",
          fromAccount: "a@b.c",
          template: { subject: "Hi", body: "Body" },
          audience: { kind: "rosterRows", rows: [{ name: "X", email: "x@y.z" }] },
          sendMode: { kind: "now" },
        }),
        {} as never,
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as { slug: string };
      expect(body.slug).toBe("demo");
      expect(createMock).toHaveBeenCalledTimes(1);
      const arg = createMock.mock.calls[0]?.[0] as {
        name: string;
        fromAccount: string;
        sendMode: { kind: string };
      };
      expect(arg.name).toBe("New One");
      expect(arg.fromAccount).toBe("a@b.c");
      expect(arg.sendMode.kind).toBe("now");
    });

    test("400 missing name", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        makeReq({
          fromAccount: "a@b.c",
          template: { subject: "Hi", body: "Body" },
          audience: { kind: "rosterRows", rows: [] },
          sendMode: { kind: "now" },
        }),
        {} as never,
      );
      expect(res.status).toBe(400);
      expect(createMock).toHaveBeenCalledTimes(0);
    });

    test("400 missing fromAccount", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        makeReq({
          name: "X",
          template: { subject: "Hi", body: "Body" },
          audience: { kind: "rosterRows", rows: [] },
          sendMode: { kind: "now" },
        }),
        {} as never,
      );
      expect(res.status).toBe(400);
    });

    test("400 missing template", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        makeReq({
          name: "X",
          fromAccount: "a@b.c",
          audience: { kind: "rosterRows", rows: [] },
          sendMode: { kind: "now" },
        }),
        {} as never,
      );
      expect(res.status).toBe(400);
    });

    test("400 missing sendMode", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        makeReq({
          name: "X",
          fromAccount: "a@b.c",
          template: { subject: "Hi", body: "Body" },
          audience: { kind: "rosterRows", rows: [] },
        }),
        {} as never,
      );
      expect(res.status).toBe(400);
    });

    test("400 invalid audience kind", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        makeReq({
          name: "X",
          fromAccount: "a@b.c",
          template: { subject: "Hi", body: "Body" },
          audience: { kind: "weird" },
          sendMode: { kind: "now" },
        }),
        {} as never,
      );
      expect(res.status).toBe(400);
    });

    test("400 malformed JSON", async () => {
      const { POST } = await import("../route");
      const req = new Request("http://127.0.0.1:3000/api/email/campaigns", {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1:3000",
          authorization: "Bearer test-token-for-route-tests-12345",
          "content-type": "application/json",
        },
        body: "not-json",
      });
      const res = await POST(req, {} as never);
      expect(res.status).toBe(400);
      expect(createMock).toHaveBeenCalledTimes(0);
    });

    test("401 without bearer", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        makeReq(
          {
            name: "X",
            fromAccount: "a@b.c",
            template: { subject: "Hi", body: "Body" },
            audience: { kind: "rosterRows", rows: [] },
            sendMode: { kind: "now" },
          },
          { auth: false },
        ),
        {} as never,
      );
      expect(res.status).toBe(401);
      expect(createMock).toHaveBeenCalledTimes(0);
    });

    test("CSV audience is forwarded verbatim", async () => {
      const { POST } = await import("../route");
      const csv = "name,email\nA,a@b.c\n";
      await POST(
        makeReq({
          name: "From CSV",
          fromAccount: "a@b.c",
          template: { subject: "Hi", body: "Body" },
          audience: { kind: "csv", csvText: csv },
          sendMode: { kind: "now" },
        }),
        {} as never,
      );
      const arg = createMock.mock.calls[0]?.[0] as { audience: { kind: string; csvText?: string } };
      expect(arg.audience.kind).toBe("csv");
      expect(arg.audience.csvText).toBe(csv);
    });

    test("scheduled sendMode is forwarded", async () => {
      const { POST } = await import("../route");
      await POST(
        makeReq({
          name: "Sched",
          fromAccount: "a@b.c",
          template: { subject: "Hi", body: "Body" },
          audience: { kind: "rosterRows", rows: [] },
          sendMode: { kind: "scheduled", at: "2026-09-01T00:00:00.000Z" },
        }),
        {} as never,
      );
      const arg = createMock.mock.calls[0]?.[0] as {
        sendMode: { kind: string; at?: string };
      };
      expect(arg.sendMode.kind).toBe("scheduled");
      expect(arg.sendMode.at).toBe("2026-09-01T00:00:00.000Z");
    });
  });
});
