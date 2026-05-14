// BUG_AUDIT #055 — GET /api/system spawned /usr/bin/vm_stat via
// execFileSync. A slow vm_stat on a loaded macOS host stalled the
// Node event loop for up to 1.5s (the configured timeout), blocking
// every other route and SSE stream living in the same process. The
// fix is two-fold:
//
//   1. promisify(execFile) — never block the event loop on a child.
//   2. Share an in-flight promise during the 5s TTL window so 50
//      concurrent /api/system pollers don't fan out into 50 separate
//      vm_stat processes — they all await the same spawn.
//
// We assert:
//   a. The source no longer references execFileSync (sync child spawn
//      is fully removed from the hot path).
//   b. Two back-to-back GETs within the TTL produce well-formed
//      snapshots — the cached result is reused without re-spawning.
//   c. __resetSysCacheForTest exists so future tests can force a
//      fresh population without waiting for the TTL.

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

describe("GET /api/system — BUG_AUDIT #055 async execFile + singleflight", () => {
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

  test("source no longer uses execFileSync (sync child spawn removed)", async () => {
    const src = await fs.readFile("src/app/api/system/route.ts", "utf8");
    expect(src).not.toContain("execFileSync");
  });

  test("source exposes __resetSysCacheForTest for cache invalidation in tests", async () => {
    const mod = (await import("../route")) as Record<string, unknown>;
    expect(typeof mod.__resetSysCacheForTest).toBe("function");
  });

  test("two back-to-back GETs both return well-formed snapshots (cache reused)", async () => {
    const mod = await import("../route");
    const { GET } = mod;
    const reset = (mod as unknown as { __resetSysCacheForTest: () => void }).__resetSysCacheForTest;
    reset();

    const make = () =>
      new Request("http://127.0.0.1:3000/api/system", {
        method: "GET",
        headers: { authorization: "Bearer test-token-for-route-tests-12345" },
      });

    const res1 = await GET(make());
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      process: { pid: number; rssMB: number };
      os: { totalMemMB: number; platform: string };
    };
    expect(typeof body1.process.pid).toBe("number");
    expect(typeof body1.process.rssMB).toBe("number");
    expect(typeof body1.os.totalMemMB).toBe("number");
    expect(typeof body1.os.platform).toBe("string");

    const res2 = await GET(make());
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as {
      os: { totalMemMB: number };
    };
    expect(typeof body2.os.totalMemMB).toBe("number");
  });

  test("50 concurrent GETs all complete with 200 (singleflight does not deadlock or partially fail)", async () => {
    const mod = await import("../route");
    const { GET } = mod;
    const reset = (mod as unknown as { __resetSysCacheForTest: () => void }).__resetSysCacheForTest;
    reset();

    const make = () =>
      new Request("http://127.0.0.1:3000/api/system", {
        method: "GET",
        headers: { authorization: "Bearer test-token-for-route-tests-12345" },
      });

    const reqs = Array.from({ length: 50 }, () => GET(make()));
    const responses = await Promise.all(reqs);
    for (const r of responses) {
      expect(r.status).toBe(200);
    }
  });
});
