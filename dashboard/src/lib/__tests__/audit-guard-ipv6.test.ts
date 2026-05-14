import { test, expect, beforeAll, afterAll } from "bun:test";
import { shouldAuditHealth } from "../audit-guard";

// BUG_AUDIT #050 — dashboards loaded on the IPv6 loopback
// (http://[::1]:18790) never appended GATEWAY_HEALTH rows because the
// audit guard only matched hostnames "localhost" and "127.0.0.1". This
// test pins that ::1 (and the [::1] URL.hostname form Node emits for
// bracketed IPv6 literals) is now accepted.

const TEST_TOKEN = "test-token-ipv6-1234567890";
let originalToken: string | undefined;

beforeAll(() => {
  originalToken = process.env.OPENCLAW_TOKEN;
  process.env.OPENCLAW_TOKEN = TEST_TOKEN;
});

afterAll(() => {
  if (originalToken === undefined) delete process.env.OPENCLAW_TOKEN;
  else process.env.OPENCLAW_TOKEN = originalToken;
});

function reqWithReferer(referer: string): Request {
  const headers = new Headers();
  headers.set("referer", referer);
  headers.set("authorization", `Bearer ${TEST_TOKEN}`);
  return new Request("http://[::1]:18790/api/health", { headers });
}

test("BUG_AUDIT #050: IPv6 loopback referer (http://[::1]:18790/history?tab=events) is accepted", () => {
  // URL.hostname on Node/Bun returns "[::1]" (brackets preserved) for
  // bracketed IPv6 literals — this is the form the audit guard sees.
  expect(new URL("http://[::1]:18790/history").hostname).toBe("[::1]");
  expect(
    shouldAuditHealth(reqWithReferer("http://[::1]:18790/history?tab=events")),
  ).toBe(true);
});

test("BUG_AUDIT #050: IPv6 loopback /history (default tab) is accepted", () => {
  expect(shouldAuditHealth(reqWithReferer("http://[::1]:18790/history"))).toBe(
    true,
  );
});

test("BUG_AUDIT #050: non-loopback host (example.com) still rejected", () => {
  expect(shouldAuditHealth(reqWithReferer("http://example.com/history"))).toBe(
    false,
  );
});
