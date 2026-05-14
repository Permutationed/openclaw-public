import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/channels/telegram", () => ({
  sendTelegram: async () => ({ ok: true, messageId: "tg1" }),
}));

// Don't mock @/lib/channels/email here — bun:test's mock.module is process-
// global and would clobber sibling test mocks (e.g. draft-maker/send tests
// mock both `sendViaOutlook` and `saveDraftViaOutlook`). Notify tests below
// only exercise the validation paths that error out before any send.

mock.module("@/lib/channels/email-audit", () => ({
  writeEmailOutboxAudit: async () => {},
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
  return new Request("http://127.0.0.1:3000/api/notify", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("API /api/notify — A#11 reject non-string fields with 400", () => {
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

  test("A#11 400 when channel is a number", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq({ channel: 123, body: "hi" }), undefined);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/channel/);
  });

  test("A#11 400 when link is a number", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq({ channel: "telegram", body: "hi", link: 123 }), undefined);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/link/);
  });

  test("A#11 400 when recipient is an object", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ channel: "telegram", body: "hi", recipient: { foo: "bar" } }),
      undefined,
    );
    expect(res.status).toBe(400);
  });

  test("A#11 400 when body field is an array", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq({ channel: "telegram", body: ["a", "b"] }), undefined);
    expect(res.status).toBe(400);
  });

  test("A#11 200 when fields are valid (dry run)", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      makeReq({ channel: "telegram", body: "hi", dry: true }),
      undefined,
    );
    expect(res.status).toBe(200);
  });

  test("A#11 still rejects empty body with 400", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq({ channel: "telegram" }), undefined);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/body/);
  });
});
