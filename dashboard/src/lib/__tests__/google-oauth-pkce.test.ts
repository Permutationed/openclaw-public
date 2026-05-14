import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * M16 fix: the OAuth flow now uses PKCE (RFC 7636) and no longer enables
 * Google's `include_granted_scopes` incremental-consent option (which would
 * silently grant any scope previously authorized for this client). These are
 * source-level invariants checked here without spinning up the full HTTP
 * flow.
 */
describe("M16 — google-oauth PKCE + scope drift fix", () => {
  const SRC = readFileSync(
    join(process.cwd(), "scripts/google-oauth.ts"),
    "utf8",
  );

  test("imports createHash for the S256 challenge", () => {
    expect(SRC).toMatch(/import\s*\{[^}]*createHash[^}]*\}\s*from\s*"node:crypto"/);
  });

  test("generates a base64url verifier of at least 43 chars", () => {
    // RFC 7636 §4.1: verifier must be 43..128 base64url chars. We use a
    // 48-byte random source → 64 base64url chars.
    expect(SRC).toMatch(/randomBytes\(\s*48\s*\)\.toString\(\s*"base64url"\s*\)/);
  });

  test("computes SHA-256 challenge in base64url", () => {
    expect(SRC).toMatch(
      /createHash\(\s*"sha256"\s*\)\.update\(\s*verifier\s*\)\.digest\(\s*"base64url"\s*\)/,
    );
  });

  test("auth URL sets code_challenge + code_challenge_method=S256", () => {
    expect(SRC).toMatch(/searchParams\.set\(\s*"code_challenge"\s*,\s*codeChallenge\s*\)/);
    expect(SRC).toMatch(
      /searchParams\.set\(\s*"code_challenge_method"\s*,\s*"S256"\s*\)/,
    );
  });

  test("token exchange forwards code_verifier", () => {
    expect(SRC).toMatch(/code_verifier:\s*opts\.codeVerifier/);
  });

  test("include_granted_scopes is no longer set on the auth URL", () => {
    // Strip line comments so the explanatory comment doesn't trigger a false
    // positive on the literal string.
    const codeOnly = SRC.replace(/\/\/.*$/gm, "");
    expect(codeOnly).not.toContain("include_granted_scopes");
  });
});
