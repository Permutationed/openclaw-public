import {
  describe,
  expect,
  test,
  mock,
  beforeEach,
  afterEach,
  afterAll,
} from "bun:test";
import type { RepliesFlowResult } from "@/lib/x/replies-flow";
import { __resetRateLimitForTests } from "@/lib/rate-limit";

let runRepliesFlowImpl: () => Promise<RepliesFlowResult>;
const runRepliesFlowMock = mock(() => runRepliesFlowImpl());

// Defensive completeness (Option A): bun's `mock.module` is process-wide,
// so this factory must declare every value export of `@/lib/x/replies-flow`.
// Otherwise downstream test files that import `MENTIONS_CURSOR_FILE` (or
// any other missing export) crash with `Export named 'X' not found`.
mock.module("@/lib/x/replies-flow", () => ({
  MENTIONS_CURSOR_FILE: () => "/tmp/openclaw-test-mentions-cursor.json",
  runRepliesFlow: runRepliesFlowMock,
}));

mock.module("@/lib/route-auth", () => ({
  requireRouteAuth: () => ({ ok: true }),
  withRouteAuth: <TCtx>(handler: (req: Request, ctx: TCtx) => Promise<Response>) =>
    async (req: Request, ctx: TCtx) => handler(req, ctx),
}));

function makeReq(body: unknown): Request {
  return new Request("http://127.0.0.1:3000/api/x/mentions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://127.0.0.1:3000",
    },
    body: JSON.stringify(body),
  });
}

describe("POST /api/x/mentions", () => {
  beforeEach(() => {
    // The route now applies a per-principal rate limit (BUG_AUDIT #012).
    // With the auth seam mocked, every test request is principal=anon and
    // thus shares one bucket — without this reset, the third call within
    // a test file would 429 before reaching the action validator.
    __resetRateLimitForTests();
    runRepliesFlowMock.mockClear();
    runRepliesFlowImpl = async () => ({
      ok: true,
      data: {
        mentionsScanned: 3,
        suggestionsAppended: 2,
        muted: 1,
        errors: 0,
        duplicates: 0,
        cursorAdvanced: true,
      },
    });
  });

  afterEach(() => {
    runRepliesFlowMock.mockClear();
  });

  // Cross-file isolation (Option B): bun's `mock.module()` is process-wide
  // and persists across test files. `mock.restore()` does NOT undo
  // `mock.module()` (per bun docs:
  // node_modules/bun-types/docs/test/mocks.mdx — "Doing so does not reset
  // the value of modules overridden with `mock.module()`."). We must
  // re-mock with the real exports, using a query-string cache-bypass to
  // import the real module while it's still mocked. This relies on
  // Option A above declaring every export name so the re-mock can
  // override every key in the module's frozen export shape.
  afterAll(async () => {
    const cb = `?bypass=${Math.random()}`;
    const realFlow = await import(`@/lib/x/replies-flow${cb}`);
    const realAuth = await import(`@/lib/route-auth${cb}`);
    mock.module(
      "@/lib/x/replies-flow",
      () =>
        Object.fromEntries(
          Object.keys(realFlow).map((k) => [
            k,
            (realFlow as Record<string, unknown>)[k],
          ]),
        ),
    );
    mock.module(
      "@/lib/route-auth",
      () =>
        Object.fromEntries(
          Object.keys(realAuth).map((k) => [
            k,
            (realAuth as Record<string, unknown>)[k],
          ]),
        ),
    );
    mock.restore();
  });

  test("action='scrape' triggers runRepliesFlow and returns flow result", async () => {
    const { POST } = await import("@/app/api/x/mentions/route");
    const res = await POST(makeReq({ action: "scrape" }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; data?: unknown };
    expect(json.ok).toBe(true);
    expect(json.data).toEqual({
      mentionsScanned: 3,
      suggestionsAppended: 2,
      muted: 1,
      errors: 0,
      duplicates: 0,
      cursorAdvanced: true,
    });
    expect(runRepliesFlowMock).toHaveBeenCalledTimes(1);
  });

  test("returns ok:false with the flow's error when the flow fails", async () => {
    runRepliesFlowImpl = async () => ({
      ok: false,
      error: "scraper not authenticated",
    });
    const { POST } = await import("@/app/api/x/mentions/route");
    const res = await POST(makeReq({ action: "scrape" }));
    const json = (await res.json()) as { ok: boolean; error?: string };
    expect(json.ok).toBe(false);
    expect(json.error).toBe("scraper not authenticated");
  });

  test("rejects unknown action with 400", async () => {
    const { POST } = await import("@/app/api/x/mentions/route");
    const res = await POST(makeReq({ action: "ferment" }));
    expect(res.status).toBe(400);
    const json = (await res.json()) as { ok: boolean; error?: string };
    expect(json.ok).toBe(false);
    expect(runRepliesFlowMock).not.toHaveBeenCalled();
  });

  test("rejects missing action with 400", async () => {
    const { POST } = await import("@/app/api/x/mentions/route");
    const res = await POST(makeReq({}));
    expect(res.status).toBe(400);
    expect(runRepliesFlowMock).not.toHaveBeenCalled();
  });
});
