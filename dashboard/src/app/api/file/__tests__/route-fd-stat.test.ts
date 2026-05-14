// BUG_AUDIT #054 — GET /api/file previously used realpathSync +
// statSync + readFileSync on the request hot path. That blocked the
// Node event loop on every served byte (chat MEDIA: tags fan a few
// dozen GETs per render) AND opened a TOCTOU window: an allowlisted
// path's stat could pass the size check, then be replaced with a much
// larger file before the readFileSync hit. The fix is to async-open
// the realpath, stat THAT fd, and read from THAT fd — same handle
// throughout, no swap-out window.

import { test, expect, describe, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

const ORIGINAL_TRUSTED = process.env.OPENCLAW_LOCAL_TRUSTED;
const ORIGINAL_TOKEN = process.env.OPENCLAW_TOKEN;

let logsDir: string;
let goodFile: string;
let goodFileContent: string;
let outsideDir: string;
let outsideFile: string;
let createdLogsDir = false;
let createdGoodFile = false;

beforeAll(async () => {
  // Use ~/.openclaw/logs since that's a default ALLOWED_PREFIXES entry —
  // we don't need to mock env this way. Create it if absent and clean up.
  logsDir = join(homedir(), ".openclaw", "logs");
  try {
    await fs.mkdir(logsDir, { recursive: true });
    createdLogsDir = true;
  } catch { /* already exists, that's fine */ }

  goodFile = join(logsDir, `route-fd-stat-test-${process.pid}-${Date.now()}.log`);
  goodFileContent = "hello from BUG_AUDIT #054 test\n";
  await fs.writeFile(goodFile, goodFileContent, "utf8");
  createdGoodFile = true;

  outsideDir = mkdtempSync(join(tmpdir(), "route-fd-stat-outside-"));
  outsideFile = join(outsideDir, "secrets.txt");
  writeFileSync(outsideFile, "must-not-be-served", "utf8");
});

afterAll(async () => {
  if (createdGoodFile) {
    try { await fs.unlink(goodFile); } catch { /* best-effort */ }
  }
  try { rmSync(outsideDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("GET /api/file — BUG_AUDIT #054 fd-stat + async I/O", () => {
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

  test("source no longer uses readFileSync / statSync (sync I/O removed from hot path)", async () => {
    const src = await fs.readFile("src/app/api/file/route.ts", "utf8");
    expect(src).not.toContain("readFileSync");
    expect(src).not.toContain("statSync");
  });

  test("serves an allowlisted file with 200 + correct body + correct mime", async () => {
    const { GET } = await import("../route");
    const url = `http://127.0.0.1:3000/api/file?path=${encodeURIComponent(goodFile)}`;
    const req = new Request(url, {
      method: "GET",
      headers: { authorization: "Bearer test-token-for-route-tests-12345" },
    });
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const text = await res.text();
    expect(text).toBe(goodFileContent);
  });

  test("404 when path does not exist", async () => {
    const { GET } = await import("../route");
    const ghost = join(logsDir, `route-fd-stat-ghost-${process.pid}-${Date.now()}.log`);
    const url = `http://127.0.0.1:3000/api/file?path=${encodeURIComponent(ghost)}`;
    const req = new Request(url, {
      method: "GET",
      headers: { authorization: "Bearer test-token-for-route-tests-12345" },
    });
    const res = await GET(req);
    expect(res.status).toBe(404);
  });

  test("403 when path is outside the allowlist", async () => {
    const { GET } = await import("../route");
    const url = `http://127.0.0.1:3000/api/file?path=${encodeURIComponent(outsideFile)}`;
    const req = new Request(url, {
      method: "GET",
      headers: { authorization: "Bearer test-token-for-route-tests-12345" },
    });
    const res = await GET(req);
    expect(res.status).toBe(403);
  });
});
