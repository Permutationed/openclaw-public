import {
  test,
  expect,
  describe,
  mock,
  beforeEach,
  afterEach,
} from "bun:test";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Mocks must be installed BEFORE the route module is imported.
// ---------------------------------------------------------------------------

let sendImpl: (input: unknown) => Promise<{
  ok: boolean;
  messageId?: string;
  error?: string;
}>;
const sendMock = mock((input: unknown) => sendImpl(input));

let saveDraftImpl: (input: unknown) => Promise<{
  ok: boolean;
  messageId?: string;
  error?: string;
}>;
const saveDraftMock = mock((input: unknown) => saveDraftImpl(input));

mock.module("@/lib/channels/email", () => ({
  sendViaOutlook: sendMock,
  saveDraftViaOutlook: saveDraftMock,
  validateOutlookEmailInput: () => ({ ok: true, value: {} }),
}));

mock.module("@/server/audit", () => ({
  appendEvent: () => null,
}));

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

const TMP_HOME = mkdtempSync(join(tmpdir(), "openclaw-send-test-"));
mock.module("@/lib/env", () => ({
  env: {
    HOME: TMP_HOME,
    PORT: 3000,
    LAMBDA_BASE_URL: "",
    LAMBDA_MODEL: "Qwen/Qwen2.5-72B-Instruct-AWQ",
  },
  getOpenclawToken: () => "test-token-for-route-tests-12345",
  getLambdaApiKey: () => "test-lambda-key",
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
  return new Request("http://127.0.0.1:3000/api/email/draft-maker/send", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const validBody = {
  to: "jane@acme.com",
  subject: "Re: Quick question",
  body: "Sure, happy to chat — Tuesday at 2pm works.",
  fromAccount: "owner@astraea.example",
  sendMode: { kind: "now" },
};

describe("POST /api/email/draft-maker/send", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    sendMock.mockClear();
    saveDraftMock.mockClear();
    sendImpl = async () => ({ ok: true, messageId: "msg-123" });
    saveDraftImpl = async () => ({ ok: true, messageId: "draft-456" });
  });
  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined)
      delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  test("happy path send-now: 200 with messageId; calls sendViaOutlook with the right shape", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq(validBody), {} as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; messageId: string };
    expect(body.ok).toBe(true);
    expect(body.messageId).toBe("msg-123");

    expect(sendMock).toHaveBeenCalledTimes(1);
    const call = sendMock.mock.calls[0]?.[0] as {
      to: string[];
      subject: string;
      body: string;
      fromAccount: string;
    };
    expect(call.to).toEqual(["jane@acme.com"]);
    expect(call.subject).toBe(validBody.subject);
    expect(call.body).toBe(validBody.body);
    expect(call.fromAccount).toBe(validBody.fromAccount);
  });

  test("scheduled mode: persists to JSONL and does NOT call sendViaOutlook", async () => {
    const { POST } = await import("../route");
    const at = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const res = await POST(
      makeReq({
        ...validBody,
        sendMode: { kind: "scheduled", at },
      }),
      {} as never,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; messageId: string };
    expect(body.ok).toBe(true);
    expect(typeof body.messageId).toBe("string");

    expect(sendMock).toHaveBeenCalledTimes(0);

    const jsonlPath = join(
      TMP_HOME,
      ".openclaw",
      "dashboard",
      "email",
      "draft-maker-scheduled.jsonl",
    );
    expect(existsSync(jsonlPath)).toBe(true);
    const lines = readFileSync(jsonlPath, "utf8").trim().split("\n");
    const last = JSON.parse(lines[lines.length - 1] ?? "{}");
    expect(last.to).toBe("jane@acme.com");
    expect(last.subject).toBe(validBody.subject);
    expect(last.fireAt).toBe(at);
    expect(typeof last.id).toBe("string");
  });

  test("missing 'to' → 400", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ ...validBody, to: "" }),
      {} as never,
    );
    expect(res.status).toBe(400);
    expect(sendMock).toHaveBeenCalledTimes(0);
  });

  test("missing subject → 400", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ ...validBody, subject: "" }),
      {} as never,
    );
    expect(res.status).toBe(400);
  });

  test("missing body → 400", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ ...validBody, body: "" }),
      {} as never,
    );
    expect(res.status).toBe(400);
  });

  test("missing fromAccount → 400", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ ...validBody, fromAccount: "" }),
      {} as never,
    );
    expect(res.status).toBe(400);
  });

  test("malformed JSON → 400", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq("not-json"), {} as never);
    expect(res.status).toBe(400);
  });

  test("missing bearer auth → 401", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq(validBody, { auth: false }), {} as never);
    expect(res.status).toBe(401);
    expect(sendMock).toHaveBeenCalledTimes(0);
  });

  test("sendViaOutlook returns ok=false → 500 with error", async () => {
    sendImpl = async () => ({ ok: false, error: "outlook crashed" });
    const { POST } = await import("../route");
    const res = await POST(makeReq(validBody), {} as never);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("outlook crashed");
  });

  test("sendViaOutlook throws → 500", async () => {
    sendImpl = async () => {
      throw new Error("boom");
    };
    const { POST } = await import("../route");
    const res = await POST(makeReq(validBody), {} as never);
    expect(res.status).toBe(500);
  });

  test("scheduled mode rejects past fireAt → 400", async () => {
    const { POST } = await import("../route");
    const at = new Date(Date.now() - 60 * 1000).toISOString();
    const res = await POST(
      makeReq({
        ...validBody,
        sendMode: { kind: "scheduled", at },
      }),
      {} as never,
    );
    expect(res.status).toBe(400);
    expect(sendMock).toHaveBeenCalledTimes(0);
  });

  test("draft mode: calls saveDraftViaOutlook and does NOT call sendViaOutlook", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({
        ...validBody,
        sendMode: { kind: "draft" },
      }),
      {} as never,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; messageId: string };
    expect(body.ok).toBe(true);
    expect(body.messageId).toBe("draft-456");
    expect(saveDraftMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledTimes(0);
  });

  test("draft mode: saveDraftViaOutlook returns ok=false → 500", async () => {
    saveDraftImpl = async () => ({ ok: false, error: "drafts folder locked" });
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({
        ...validBody,
        sendMode: { kind: "draft" },
      }),
      {} as never,
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("drafts folder locked");
  });
});
