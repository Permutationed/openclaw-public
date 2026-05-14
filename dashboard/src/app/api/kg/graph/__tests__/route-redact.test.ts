// BUG_AUDIT #048: /api/kg/graph must NOT echo raw mem0 exception
// text. The catch path now goes through respondError which logs the
// detail server-side and emits a stable public message.

import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";

mock.module("@/server/boot", () => ({
  ensureBooted: async () => {},
}));

mock.module("@/lib/mem0", () => ({
  getKG: () => ({
    graph: async () => {
      throw new Error(
        "sqlite: corrupt b-tree\n    at fn (/abs/path/to/mem0/graph.ts:55:7)",
      );
    },
  }),
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("API /api/kg/graph — BUG_AUDIT #048 redaction", () => {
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

  test("500 response body redacts absolute path + stack frame", async () => {
    const { GET } = await import("../route");
    const url = "http://127.0.0.1:3000/api/kg/graph";
    const req = new Request(url, {
      headers: {
        origin: "http://127.0.0.1:3000",
        authorization: "Bearer test-token-for-route-tests-12345",
      },
    });
    const res = await GET(req as never);
    expect(res.status).toBe(500);
    const body = await res.json();
    const wire = JSON.stringify(body);
    expect(wire).not.toContain("at fn (");
    expect(wire).not.toContain("/abs/path/to/");
    expect(wire).not.toContain("sqlite:");
    expect(body.error).toBe("kg graph failed");
  });

  test("source: catch goes through respondError, no raw err.message return", async () => {
    const src = await fs.readFile("src/app/api/kg/graph/route.ts", "utf8");
    expect(src).toContain("respondError");
    expect(src).not.toMatch(/error:\s*\(?err as Error\)?\.message/);
  });
});
