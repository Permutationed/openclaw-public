/**
 * Tests for components/safe-href.ts. See B#8 / B#9.
 */
import { test, expect } from "bun:test";
import { safeExternalHref } from "./safe-href";

const LINKEDIN = ["linkedin.com"] as const;

test("safeExternalHref accepts https://www.linkedin.com/...", () => {
  expect(
    safeExternalHref("https://www.linkedin.com/in/alice", LINKEDIN),
  ).toBe("https://www.linkedin.com/in/alice");
});

test("safeExternalHref accepts apex linkedin.com", () => {
  expect(safeExternalHref("https://linkedin.com/in/alice", LINKEDIN)).toBe(
    "https://linkedin.com/in/alice",
  );
});

test("safeExternalHref rejects javascript: scheme", () => {
  expect(
    safeExternalHref("javascript:alert(1)", LINKEDIN),
  ).toBeUndefined();
  expect(
    safeExternalHref("JaVaScRiPt:alert(1)", LINKEDIN),
  ).toBeUndefined();
});

test("safeExternalHref rejects data: scheme", () => {
  expect(
    safeExternalHref("data:text/html,<script>alert(1)</script>", LINKEDIN),
  ).toBeUndefined();
});

test("safeExternalHref rejects vbscript: scheme", () => {
  expect(
    safeExternalHref("vbscript:msgbox", LINKEDIN),
  ).toBeUndefined();
});

test("safeExternalHref rejects suffix-impersonation host", () => {
  expect(
    safeExternalHref("https://linkedin.com.evil.tld/in/x", LINKEDIN),
  ).toBeUndefined();
});

test("safeExternalHref rejects unknown host", () => {
  expect(safeExternalHref("https://example.com/", LINKEDIN)).toBeUndefined();
});

test("safeExternalHref rejects malformed URLs", () => {
  expect(safeExternalHref("not a url", LINKEDIN)).toBeUndefined();
  expect(safeExternalHref("", LINKEDIN)).toBeUndefined();
  expect(safeExternalHref(undefined, LINKEDIN)).toBeUndefined();
  expect(safeExternalHref(null, LINKEDIN)).toBeUndefined();
});

test("safeExternalHref host check is case-insensitive", () => {
  expect(
    safeExternalHref("https://WWW.LinkedIn.COM/in/alice", LINKEDIN),
  ).toContain("linkedin.com");
});

test("safeExternalHref allows http: when allowlisted host matches", () => {
  expect(
    safeExternalHref("http://linkedin.com/in/x", LINKEDIN),
  ).toBe("http://linkedin.com/in/x");
});
