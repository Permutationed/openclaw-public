// BUG_AUDIT #009: /api/channels/[channel]/source/import text/csv path
// must reject oversize bodies with 413 BEFORE buffering. The fix swaps
// the unbounded `await req.text()` for `boundedTextBody`. Cap: 10 MiB.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/pacer/settings", () => ({
  VALID_CHANNELS: ["email", "linkedin", "x"],
  readPacer: () => ({
    enabled: false,
    burstTotal: 0,
    burstWindowMinutes: 0,
    source: { kind: "csv" as const },
  }),
}));

mock.module("@/lib/pacer/sources/email-campaign", () => ({
  writeCampaignTargetsCsv: async () => {},
}));

mock.module("@/lib/pacer/sources/csv", () => ({
  importCsv: async () => ({ enqueued: 0, skipped: 0, totalRows: 0 }),
}));

mock.module("@/lib/env", () => ({
  env: {
    HOME: "/tmp/openclaw-channels-import-bound",
    PORT: 3000,
  },
  getOpenclawToken: () => process.env.OPENCLAW_TOKEN ?? "",
  getLambdaApiKey: () => "test-lambda-key",
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

describe("API /api/channels/[channel]/source/import — BUG_AUDIT #009 csv body cap", () => {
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

  test("rejects text/csv body with Content-Length > cap with 413 (CL preflight)", async () => {
    const { POST } = await import("../route");
    const req = new Request("http://127.0.0.1:3000/api/channels/email/source/import", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "text/csv",
        "content-length": String(MAX_IMPORT_BYTES + 1),
      },
      body: "name,profile_url,email,first_message\nfoo,,foo@x,hi\n",
    });
    const res = await POST(req, { params: Promise.resolve({ channel: "email" }) });
    expect(res.status).toBe(413);
  });

  test("streams text/csv with no Content-Length, aborts at cap with 413", async () => {
    const { POST } = await import("../route");

    // Build a ReadableStream bigger than MAX_IMPORT_BYTES (10MB) with
    // NO Content-Length. The CL preflight CANNOT fire — only the
    // streaming guard inside boundedTextBody can save us.
    const CHUNK = 64 * 1024; // 64 KB
    const TOTAL = MAX_IMPORT_BYTES + 256 * 1024; // ~10.25 MB
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (pulled >= TOTAL) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(CHUNK);
        chunk.fill(0x41); // 'A'
        controller.enqueue(chunk);
        pulled += chunk.byteLength;
      },
    });

    const req = new Request("http://127.0.0.1:3000/api/channels/email/source/import", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
        "content-type": "text/csv",
      },
      body,
      // @ts-expect-error - duplex is a valid RequestInit option in Node fetch.
      duplex: "half",
    });
    const res = await POST(req, { params: Promise.resolve({ channel: "email" }) });
    expect(res.status).toBe(413);

    // Streaming bound: producer side must NOT have been fully drained.
    // Allow a generous slack but well under the full 10.25MB.
    expect(pulled).toBeLessThan(MAX_IMPORT_BYTES + CHUNK * 4);
  });
});
