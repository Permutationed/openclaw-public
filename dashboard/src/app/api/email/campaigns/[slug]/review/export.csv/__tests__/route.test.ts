import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

interface CampaignReview {
  schemaVersion: number;
  generatedAt: string;
  modelId: string;
  replyCountAtGeneration: number;
  rosterCountAtGeneration: number;
  executiveSummary: unknown;
  themes: unknown[];
  rankedResponders: Array<{
    email: string;
    name: string;
    company: string | null;
    role: string | null;
    score: string;
    intentTags: string[];
    themeLabel: string;
    rationale: string;
    replyExcerpt: string;
    receivedAt: string;
  }>;
  spotlightNonResponders: unknown[];
}

let loadImpl: (slug: string) => Promise<CampaignReview | null>;
const loadMock = mock((slug: string) => loadImpl(slug));
mock.module("@/lib/email/campaign-review", () => ({
  loadCampaignReview: loadMock,
}));

mock.module("@/lib/email/campaigns", () => ({
  assertSafeSlug: (s: string) => {
    if (typeof s !== "string" || !s) throw new Error("slug required");
    if (!/^[a-z0-9][a-z0-9-]*$/.test(s)) {
      throw new Error("slug contains illegal characters");
    }
  },
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

function makeReq(slug = "demo", auth = true): Request {
  const headers: Record<string, string> = {
    origin: "http://127.0.0.1:3000",
  };
  if (auth) {
    headers.authorization = "Bearer test-token-for-route-tests-12345";
  }
  return new Request(
    `http://127.0.0.1:3000/api/email/campaigns/${slug}/review/export.csv`,
    { method: "GET", headers },
  );
}

function makeCtx(slug = "demo"): { params: Promise<{ slug: string }> } {
  return { params: Promise.resolve({ slug }) };
}

describe("API /api/email/campaigns/[slug]/review/export.csv", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    loadMock.mockClear();
    loadImpl = async () => emptyReview();
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  function emptyReview(): CampaignReview {
    return {
      schemaVersion: 1,
      generatedAt: "2026-05-01T00:00:00.000Z",
      modelId: "qwen-test",
      replyCountAtGeneration: 0,
      rosterCountAtGeneration: 0,
      executiveSummary: null,
      themes: [],
      rankedResponders: [],
      spotlightNonResponders: [],
    };
  }

  // A#5: export must NOT regenerate. Returns 409 when no cache exists.
  test("A#5 returns 409 when review cache missing (does NOT regenerate)", async () => {
    loadImpl = async () => null;
    const { GET } = await import("../route");
    const res = await GET(makeReq(), makeCtx() as never);
    expect(res.status).toBe(409);
  });

  test("A#5 returns CSV with headers when cache present", async () => {
    const { GET } = await import("../route");
    const res = await GET(makeReq(), makeCtx() as never);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text.split("\n")[0]).toBe(
      "rank,name,email,company,role,score,intent_tags,theme,rationale,reply_excerpt,received_at",
    );
  });

  // A#7: CSV formula injection — leading =, +, -, @, TAB, CR all get prefixed.
  test("A#7 prefixes formula-leading cells with single quote", async () => {
    loadImpl = async () => ({
      ...emptyReview(),
      replyCountAtGeneration: 1,
      rankedResponders: [
        {
          email: "x@y.z",
          name: "=HYPERLINK(\"evil\")",
          company: "+1234",
          role: "-bad",
          score: "hot",
          intentTags: ["@mention"],
          themeLabel: "\tTabbed",
          rationale: "\rcarriage",
          replyExcerpt: "normal text",
          receivedAt: "2026-05-01T00:00:00.000Z",
        },
      ],
    });
    const { GET } = await import("../route");
    const res = await GET(makeReq(), makeCtx() as never);
    expect(res.status).toBe(200);
    const text = await res.text();
    const dataLine = text.split("\n")[1] ?? "";
    // After neutralization: each formula-prefixed cell becomes single-quoted
    // and may also be CSV-quoted because of internal special chars.
    // We assert the leading quote is present in each cell.
    expect(dataLine).toContain("'=HYPERLINK");
    expect(dataLine).toContain("'+1234");
    expect(dataLine).toContain("'-bad");
    // intentTags joined with "; " — first char is @
    expect(dataLine).toContain("'@mention");
    expect(dataLine).toContain("'\tTabbed");
    // \r leading should be escaped + quoted
    expect(dataLine).toContain("'\r");
  });

  test("A#7 leaves benign cells unchanged", async () => {
    loadImpl = async () => ({
      ...emptyReview(),
      replyCountAtGeneration: 1,
      rankedResponders: [
        {
          email: "x@y.z",
          name: "Alice",
          company: "Acme",
          role: "VP",
          score: "warm",
          intentTags: ["pricing"],
          themeLabel: "Pricing questions",
          rationale: "wants intro deck",
          replyExcerpt: "Yes please",
          receivedAt: "2026-05-01T00:00:00.000Z",
        },
      ],
    });
    const { GET } = await import("../route");
    const res = await GET(makeReq(), makeCtx() as never);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("1,Alice,x@y.z,Acme,VP,warm,pricing");
  });

  test("400 on invalid slug", async () => {
    const { GET } = await import("../route");
    const res = await GET(makeReq("Bad!Slug"), makeCtx("Bad!Slug") as never);
    expect(res.status).toBe(400);
  });

  test("401 without bearer", async () => {
    const { GET } = await import("../route");
    const res = await GET(makeReq("demo", false), makeCtx() as never);
    expect(res.status).toBe(401);
  });
});
