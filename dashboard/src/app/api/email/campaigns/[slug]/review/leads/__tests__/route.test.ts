import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

let getCampaignImpl: (slug: string) => Promise<unknown>;
const getCampaignMock = mock((slug: string) => getCampaignImpl(slug));

let testRoot = "";

mock.module("@/lib/email/campaigns", () => ({
  assertSafeSlug: (s: string) => {
    if (typeof s !== "string" || !s) throw new Error("slug required");
    if (!/^[a-z0-9][a-z0-9-]*$/.test(s)) {
      throw new Error("slug contains illegal characters");
    }
  },
  campaignDir: (s: string) => join(testRoot, s),
  getCampaign: getCampaignMock,
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

const fakeDetail = {
  slug: "demo",
  roster: [
    { name: "Alice", email: "alice@example.com", extras: {} },
    { name: "Bob", email: "bob@example.com", extras: {} },
  ],
};

function makeReq(
  body: unknown,
  opts: { auth?: boolean; slug?: string } = {},
): Request {
  const headers: Record<string, string> = {
    origin: "http://127.0.0.1:3000",
    "content-type": "application/json",
  };
  if (opts.auth !== false) {
    headers.authorization = "Bearer test-token-for-route-tests-12345";
  }
  return new Request(
    `http://127.0.0.1:3000/api/email/campaigns/${opts.slug ?? "demo"}/review/leads`,
    {
      method: "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
}

function makeCtx(slug = "demo"): { params: Promise<{ slug: string }> } {
  return { params: Promise.resolve({ slug }) };
}

async function readQueueLines(): Promise<Array<{ email: string }>> {
  const queuePath = join(testRoot, "demo", ".followup-queue.jsonl");
  let raw = "";
  try {
    raw = await fs.readFile(queuePath, "utf8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as { email: string });
}

describe("API /api/email/campaigns/[slug]/review/leads — A#8 dedupe", () => {
  beforeEach(async () => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    getCampaignMock.mockClear();
    getCampaignImpl = async () => fakeDetail;
    testRoot = join(
      tmpdir(),
      `openclaw-leads-test-${randomBytes(6).toString("hex")}`,
    );
    await fs.mkdir(join(testRoot, "demo"), { recursive: true });
  });
  afterEach(async () => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
    try {
      await fs.rm(testRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  test("A#8 dedupes within request — duplicate emails added once", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({
        action: "queue",
        emails: [
          "alice@example.com",
          "alice@example.com",
          "ALICE@example.com",
        ],
      }),
      makeCtx() as never,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { queued: number; skippedDuplicate: number };
    expect(body.queued).toBe(1);
    expect(body.skippedDuplicate).toBe(2);
    const lines = await readQueueLines();
    expect(lines).toHaveLength(1);
  });

  test("A#8 dedupes against existing queue contents", async () => {
    const queuePath = join(testRoot, "demo", ".followup-queue.jsonl");
    await fs.writeFile(
      queuePath,
      JSON.stringify({
        email: "alice@example.com",
        queuedAt: "2026-04-01T00:00:00.000Z",
        queuedBy: "review-page",
      }) + "\n",
      "utf8",
    );
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({
        action: "queue",
        emails: ["alice@example.com", "bob@example.com"],
      }),
      makeCtx() as never,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { queued: number; skippedDuplicate: number };
    expect(body.queued).toBe(1);
    expect(body.skippedDuplicate).toBe(1);
    const lines = await readQueueLines();
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.email).sort()).toEqual([
      "alice@example.com",
      "bob@example.com",
    ]);
  });

  test("400 unknown action", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ action: "draft", emails: ["alice@example.com"] }),
      makeCtx() as never,
    );
    expect(res.status).toBe(400);
  });

  test("400 emails not in roster", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ action: "queue", emails: ["intruder@example.com"] }),
      makeCtx() as never,
    );
    expect(res.status).toBe(400);
  });

  test("404 when campaign missing", async () => {
    getCampaignImpl = async () => null;
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ action: "queue", emails: ["alice@example.com"] }),
      makeCtx("nope") as never,
    );
    expect(res.status).toBe(404);
  });

  test("401 without bearer", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq(
        { action: "queue", emails: ["alice@example.com"] },
        { auth: false },
      ),
      makeCtx() as never,
    );
    expect(res.status).toBe(401);
  });
});
