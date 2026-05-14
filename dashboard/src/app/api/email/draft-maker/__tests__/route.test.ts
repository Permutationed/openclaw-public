import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

// ---------------------------------------------------------------------------
// Mocks must be installed BEFORE the route module is imported.
// ---------------------------------------------------------------------------

class DailyCapExceededError extends Error {
  constructor(message = "daily AI draft cap reached") {
    super(message);
    this.name = "DailyCapExceededError";
  }
}

class DraftAlreadyHandledError extends Error {
  constructor(message = "thread already has a later outbound reply") {
    super(message);
    this.name = "DraftAlreadyHandledError";
  }
}

interface DraftRequest {
  prompt: string;
  fromAccount?: string;
  threadId?: string;
  recipientEmail?: string;
  recipientName?: string;
}

interface DraftResponse {
  to: string;
  subject: string;
  body: string;
  fromAccount: string;
  citations: { source: string; refKey: string; snippet: string }[];
}

let makeDraftImpl: (req: DraftRequest) => Promise<DraftResponse>;
const makeDraftMock = mock((req: DraftRequest) => makeDraftImpl(req));

mock.module("@/lib/email/draft-maker", () => ({
  makeDraft: makeDraftMock,
  DraftAlreadyHandledError,
}));

mock.module("@/lib/email/ai-draft", () => ({
  DailyCapExceededError,
}));

// openLeadsDb hits sqlite — stub so the route test stays hermetic.
const closeMock = mock(() => {});
mock.module("@/lib/leads/db", () => ({
  openLeadsDb: () => ({ close: closeMock }),
}));

mock.module("@/server/audit", () => ({
  appendEvent: () => null,
}));

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

let lambdaApiKey = "test-lambda-key";
let lambdaBaseUrl = "http://lambda.test/v1";
mock.module("@/lib/env", () => ({
  env: {
    HOME: "/tmp/openclaw-email-draft-maker-route-test",
    get LAMBDA_BASE_URL() {
      return lambdaBaseUrl;
    },
  },
  getLambdaApiKey: () => lambdaApiKey,
  getOpenclawToken: () => process.env.OPENCLAW_TOKEN ?? "",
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
  return new Request("http://127.0.0.1:3000/api/email/draft-maker", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

const baseDraftResp: DraftResponse = {
  to: "jane@acme.com",
  subject: "Re: Quick question",
  body: "Sure, happy to chat — Tuesday at 2pm works.",
  fromAccount: "owner@astraea.example",
  citations: [
    { source: "hyper", refKey: "ask", snippet: "Acme is a Series B biotech." },
  ],
};

describe("POST /api/email/draft-maker", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    makeDraftMock.mockClear();
    closeMock.mockClear();
    lambdaApiKey = "test-lambda-key";
    lambdaBaseUrl = "http://lambda.test/v1";
    makeDraftImpl = async () => baseDraftResp;
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("happy path: 200 with DraftResponse + draftId", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({
        prompt: "Reply to Jane saying I'm happy to chat",
        recipientEmail: "jane@acme.com",
      }),
      {} as never,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as DraftResponse & { draftId: string };
    expect(body.to).toBe("jane@acme.com");
    expect(body.body).toBe(baseDraftResp.body);
    expect(body.subject).toBe(baseDraftResp.subject);
    expect(body.fromAccount).toBe(baseDraftResp.fromAccount);
    expect(body.citations).toEqual(baseDraftResp.citations);
    // draftId is a UUID v4-ish string.
    expect(typeof body.draftId).toBe("string");
    expect(body.draftId.length).toBeGreaterThan(8);

    expect(makeDraftMock).toHaveBeenCalledTimes(1);
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  test("missing prompt: 400, makeDraft not invoked", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ recipientEmail: "x@y.z" }),
      {} as never,
    );
    expect(res.status).toBe(400);
    expect(makeDraftMock).toHaveBeenCalledTimes(0);
  });

  test("malformed JSON body: 400", async () => {
    const { POST } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/email/draft-maker", {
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
    expect(makeDraftMock).toHaveBeenCalledTimes(0);
  });

  test("DailyCapExceededError → 429", async () => {
    makeDraftImpl = async () => {
      throw new DailyCapExceededError();
    };
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ prompt: "hi", recipientEmail: "x@y.z" }),
      {} as never,
    );
    expect(res.status).toBe(429);
    // DB still closed.
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  test("already-answered thread → 409", async () => {
    makeDraftImpl = async () => {
      throw new DraftAlreadyHandledError();
    };
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ prompt: "reply", threadId: "thread-abc" }),
      {} as never,
    );
    expect(res.status).toBe(409);
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  test("missing Lambda key: 503, makeDraft not invoked", async () => {
    lambdaApiKey = "";
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ prompt: "hi", recipientEmail: "x@y.z" }),
      {} as never,
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("LLM unconfigured: set LAMBDA_API_KEY");
    expect(makeDraftMock).toHaveBeenCalledTimes(0);
    expect(closeMock).toHaveBeenCalledTimes(0);
  });

  test("missing Lambda base URL: 503, makeDraft not invoked", async () => {
    lambdaBaseUrl = "";
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ prompt: "hi", recipientEmail: "x@y.z" }),
      {} as never,
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("LLM unconfigured: set LAMBDA_BASE_URL");
    expect(makeDraftMock).toHaveBeenCalledTimes(0);
    expect(closeMock).toHaveBeenCalledTimes(0);
  });

  test("missing bearer auth: 401, makeDraft not invoked", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ prompt: "hi", recipientEmail: "x@y.z" }, { auth: false }),
      {} as never,
    );
    expect(res.status).toBe(401);
    expect(makeDraftMock).toHaveBeenCalledTimes(0);
    expect(closeMock).toHaveBeenCalledTimes(0);
  });

  test("unexpected error: 500, db still closed", async () => {
    makeDraftImpl = async () => {
      throw new Error("bedrock blew up");
    };
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ prompt: "hi", recipientEmail: "x@y.z" }),
      {} as never,
    );
    expect(res.status).toBe(500);
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  test("forwards optional fields (threadId, fromAccount, recipientName) to makeDraft", async () => {
    const { POST } = await import("../route");
    await POST(
      makeReq({
        prompt: "yes",
        threadId: "thread-abc",
        fromAccount: "owner@astraea.example",
        recipientName: "Jane Doe",
        recipientEmail: "jane@acme.com",
      }),
      {} as never,
    );
    const arg = makeDraftMock.mock.calls[0]?.[0] as DraftRequest;
    expect(arg.prompt).toBe("yes");
    expect(arg.threadId).toBe("thread-abc");
    expect(arg.fromAccount).toBe("owner@astraea.example");
    expect(arg.recipientName).toBe("Jane Doe");
    expect(arg.recipientEmail).toBe("jane@acme.com");
  });
});
