import { test, expect, beforeAll, afterAll } from "bun:test";
import { shouldAuditHealth } from "../lib/audit-guard";

// The guard requires (1) audit-events referer + (2) loopback host +
// (3) bearer token matching OPENCLAW_TOKEN. The token gate was added
// during the upstream merge to prevent a cross-origin POST riding the
// user's session cookies from triggering the audit-write side-effect.
const TEST_TOKEN = "test-token-1234567890";
let originalToken: string | undefined;

beforeAll(() => {
  originalToken = process.env.OPENCLAW_TOKEN;
  process.env.OPENCLAW_TOKEN = TEST_TOKEN;
});

afterAll(() => {
  if (originalToken === undefined) delete process.env.OPENCLAW_TOKEN;
  else process.env.OPENCLAW_TOKEN = originalToken;
});

function reqWithReferer(
  referer: string | null,
  options?: { token?: string | null; host?: string },
): Request {
  const headers = new Headers();
  if (referer !== null) headers.set("referer", referer);
  // Default to a valid Bearer token; pass `token: null` to omit it,
  // or `token: "..."` to use a different value.
  if (options?.token !== null) {
    headers.set("authorization", `Bearer ${options?.token ?? TEST_TOKEN}`);
  }
  return new Request("http://127.0.0.1:18790/api/health", { headers });
}

test("legacy /audit referer (loopback + bearer) triggers audit-write", () => {
  expect(shouldAuditHealth(reqWithReferer("http://127.0.0.1:18790/audit"))).toBe(true);
});

test("/history with no tab triggers audit-write (events is the default tab)", () => {
  expect(shouldAuditHealth(reqWithReferer("http://127.0.0.1:18790/history"))).toBe(true);
});

test("/history?tab=events triggers audit-write", () => {
  expect(shouldAuditHealth(reqWithReferer("http://127.0.0.1:18790/history?tab=events"))).toBe(true);
});

test("/history?tab=transcripts does NOT trigger audit-write", () => {
  expect(shouldAuditHealth(reqWithReferer("http://127.0.0.1:18790/history?tab=transcripts"))).toBe(false);
});

test("/history?tab=schedule does NOT trigger audit-write", () => {
  expect(shouldAuditHealth(reqWithReferer("http://127.0.0.1:18790/history?tab=schedule"))).toBe(false);
});

test("/email referer does not trigger audit-write", () => {
  expect(shouldAuditHealth(reqWithReferer("http://127.0.0.1:18790/email"))).toBe(false);
});

test("missing referer returns false", () => {
  expect(shouldAuditHealth(reqWithReferer(null))).toBe(false);
});

test("malformed referer returns false", () => {
  expect(shouldAuditHealth(reqWithReferer("not a url"))).toBe(false);
});

test("non-loopback referer is rejected even with a valid token", () => {
  // Even an audit-events surface served from a non-loopback host must not
  // be honored — Referer is caller-controlled.
  expect(shouldAuditHealth(reqWithReferer("https://attacker.example.com/history"))).toBe(false);
});

test("missing bearer token is rejected even on loopback audit referer", () => {
  expect(
    shouldAuditHealth(reqWithReferer("http://127.0.0.1:18790/history", { token: null })),
  ).toBe(false);
});

test("wrong bearer token is rejected", () => {
  expect(
    shouldAuditHealth(
      reqWithReferer("http://127.0.0.1:18790/history", { token: "not-the-token" }),
    ),
  ).toBe(false);
});

// ── BUG_AUDIT #127 — keychain-only setups must work ──────────────────────

test("BUG_AUDIT #127: source uses getOpenclawToken(), not raw process.env.OPENCLAW_TOKEN", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const src = readFileSync(
    join(process.cwd(), "src/lib/audit-guard.ts"),
    "utf8",
  );
  expect(src).toMatch(/import\s*\{\s*getOpenclawToken\s*\}\s*from\s*"@\/lib\/env"/);
  expect(src).toContain("getOpenclawToken()");
  // The audit-guard must not READ OPENCLAW_TOKEN directly from process.env
  // (the regression #127 was caused by exactly that pattern). We strip
  // comment lines first so the comment that explains the bug doesn't
  // false-positive this assertion.
  const codeOnly = src
    .split("\n")
    .filter((line) => !/^\s*\*|\/\//.test(line))
    .join("\n");
  expect(codeOnly).not.toMatch(/process\.env\.OPENCLAW_TOKEN/);
});

test("BUG_AUDIT #127: env-only setup still authorizes (regression: env path still works)", () => {
  // The pre-fix behavior path (env-set token) must still authorize after the
  // fix routes through getOpenclawToken — getOpenclawToken honors env first.
  expect(shouldAuditHealth(reqWithReferer("http://127.0.0.1:18790/history"))).toBe(true);
});
