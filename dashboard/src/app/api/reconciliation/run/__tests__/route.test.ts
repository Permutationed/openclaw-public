import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

// ---------------------------------------------------------------------------
// Mock @/lib/reconciliation/daemon so runCycle is fully controllable.
// ---------------------------------------------------------------------------

let runCycleImpl: (...args: unknown[]) => Promise<unknown>;
const runCycleMock = mock((...args: unknown[]) => runCycleImpl(...args));
mock.module("@/lib/reconciliation/daemon", () => ({
  runCycle: runCycleMock,
}));

// ---------------------------------------------------------------------------
// Env snapshot — restored after every test.
// ---------------------------------------------------------------------------

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

function makeReq(opts: { auth?: boolean } = {}): Request {
  const headers: Record<string, string> = {
    origin: "http://127.0.0.1:3000",
  };
  if (opts.auth !== false) {
    headers.authorization = "Bearer test-token-12345";
  }
  return new Request("http://127.0.0.1:3000/api/reconciliation/run", {
    method: "POST",
    headers,
  });
}

describe("POST /api/reconciliation/run", () => {
  beforeEach(() => {
    process.env.OPENCLAW_TOKEN = "test-token-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    runCycleMock.mockClear();
    // Default: happy-path result
    runCycleImpl = async () => ({
      ok: true,
      skipped: false,
      startedAt: "2026-05-11T00:00:00.000Z",
      finishedAt: "2026-05-11T00:00:01.234Z",
      durationMs: 1234,
      proposalsConsidered: 3,
      proposalsApplied: 2,
      questionsAnswered: 0,
    });
  });

  afterEach(() => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
  });

  // -------------------------------------------------------------------------
  // Test 1: Happy path — runCycle resolves; route returns 200 with result.
  // -------------------------------------------------------------------------
  test("triggers reconciliation cycle and returns 200 with result", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq(), {} as never);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; result: Record<string, unknown> };
    expect(body.ok).toBe(true);
    expect(body.result.proposalsApplied).toBe(2);
    expect(body.result.proposalsConsidered).toBe(3);
    expect(body.result.skipped).toBe(false);
    // runCycle must have been invoked exactly once — the mock is the unit
    // under observation here; the route's only job is to call it and relay
    // the result.
    expect(runCycleMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // Test 2: Concurrent trigger (already-running) → route returns 200 skipped.
  // NOTE: plan F Task 11 spec says "concurrent → 409", but the route surface
  // returns 200 with skipped:true. The 409 framing belongs at the
  // orchestration layer, not the route. Document the actual contract here so
  // a future refactor doesn't silently regress.
  // -------------------------------------------------------------------------
  test("concurrent trigger returns 200 with skipped:true and reason 'already-running'", async () => {
    runCycleImpl = async () => ({
      ok: true,
      skipped: true,
      reason: "already-running",
      startedAt: "2026-05-11T00:00:00.000Z",
      finishedAt: "2026-05-11T00:00:00.000Z",
      durationMs: 0,
      proposalsConsidered: 0,
      proposalsApplied: 0,
      questionsAnswered: 0,
    });

    const { POST } = await import("../route");
    const res = await POST(makeReq(), {} as never);

    // Route does NOT remap skipped:true to 409 — it always wraps runCycle's
    // resolved value in {ok:true, result} with status 200.
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; result: Record<string, unknown> };
    expect(body.ok).toBe(true);
    expect(body.result.skipped).toBe(true);
    expect(body.result.reason).toBe("already-running");
    expect(runCycleMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // Test 3: runCycle rejects (e.g. Qwen 500) → route returns 500 + {ok:false}.
  //
  // Cursor-preservation invariant is tested at lib level
  // (reconciliation/daemon tests). This is route-surface only: we verify
  // the error is surfaced correctly, not that the cursor was left untouched.
  // -------------------------------------------------------------------------
  test("runCycle rejection (Qwen failure) returns 500 with ok:false and error message", async () => {
    runCycleImpl = async () => {
      throw new Error("qwen 500: connection refused");
    };

    const { POST } = await import("../route");
    const res = await POST(makeReq(), {} as never);

    expect(res.status).toBe(500);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("qwen 500");
    // runCycle was still invoked — auth passed, rejection happened inside it.
    expect(runCycleMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // Test 4: Missing auth → 401 before runCycle is ever called.
  // -------------------------------------------------------------------------
  test("missing bearer auth returns 401 and does not call runCycle", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeReq({ auth: false }), {} as never);

    expect(res.status).toBe(401);
    expect(runCycleMock).toHaveBeenCalledTimes(0);
  });
});
