import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

let testDir = "";

mock.module("@/lib/flows/self-check", () => ({
  selfCheckStateDir: () => testDir,
}));

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

function makeReq(opts: { auth?: boolean } = {}): Request {
  const headers: Record<string, string> = {
    origin: "http://127.0.0.1:3000",
  };
  if (opts.auth !== false) {
    headers.authorization = "Bearer test-token-for-route-tests-12345";
  }
  return new Request("http://127.0.0.1:3000/api/flows/self-check-history", {
    method: "GET",
    headers,
  });
}

describe("API /api/flows/self-check-history — A#13", () => {
  beforeEach(async () => {
    process.env.OPENCLAW_TOKEN = "test-token-for-route-tests-12345";
    process.env.OPENCLAW_LOCAL_TRUSTED = "false";
    testDir = join(
      tmpdir(),
      `openclaw-selfcheck-test-${randomBytes(6).toString("hex")}`,
    );
  });
  afterEach(async () => {
    if (ORIGINAL_TRUSTED === undefined) delete process.env.OPENCLAW_LOCAL_TRUSTED;
    else process.env.OPENCLAW_LOCAL_TRUSTED = ORIGINAL_TRUSTED;
    if (ORIGINAL_TOKEN === undefined) delete process.env.OPENCLAW_TOKEN;
    else process.env.OPENCLAW_TOKEN = ORIGINAL_TOKEN;
    try {
      await fsp.rm(testDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  test("A#13 returns empty success on ENOENT (state dir missing)", async () => {
    const { GET } = await import("../route");
    const res = await GET(makeReq(), {} as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: unknown[]; cutoff: unknown };
    expect(body.runs).toEqual([]);
    expect(body.cutoff).toBeNull();
  });

  test("A#13 rejects malformed last.json (returns null cutoff, NOT garbage)", async () => {
    await fsp.mkdir(testDir, { recursive: true });
    await fsp.writeFile(
      join(testDir, "last.json"),
      JSON.stringify("not-an-object"),
      "utf8",
    );
    const { GET } = await import("../route");
    const res = await GET(makeReq(), {} as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { cutoff: unknown };
    expect(body.cutoff).toBeNull();
  });

  test("A#13 rejects last.json with wrong field types", async () => {
    await fsp.mkdir(testDir, { recursive: true });
    await fsp.writeFile(
      join(testDir, "last.json"),
      JSON.stringify({ ts: 12345 }),
      "utf8",
    );
    const { GET } = await import("../route");
    const res = await GET(makeReq(), {} as never);
    const body = (await res.json()) as { cutoff: unknown };
    expect(body.cutoff).toBeNull();
  });

  test("A#13 returns valid cutoff shape unchanged", async () => {
    await fsp.mkdir(testDir, { recursive: true });
    await fsp.writeFile(
      join(testDir, "last.json"),
      JSON.stringify({ ts: "2026-05-01T00:00:00Z", passed: 5, failed: 1 }),
      "utf8",
    );
    const { GET } = await import("../route");
    const res = await GET(makeReq(), {} as never);
    const body = (await res.json()) as {
      cutoff: { ts: string; passed: number; failed: number } | null;
    };
    expect(body.cutoff).not.toBeNull();
    expect(body.cutoff?.passed).toBe(5);
    expect(body.cutoff?.failed).toBe(1);
  });

  test("A#13 returns 500 on non-ENOENT readdir failure", async () => {
    // Create a regular file at testDir so readdir fails with ENOTDIR.
    await fsp.writeFile(testDir, "not a directory", "utf8");
    const { GET } = await import("../route");
    const res = await GET(makeReq(), {} as never);
    expect(res.status).toBe(500);
  });
});
