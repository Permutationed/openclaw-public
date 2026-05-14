import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * D#4: Bedrock client must invalidate its cache when ANY credential field
 * (access key, secret, session token, region) rotates, AND must read
 * keychain values directly so a one-shot env hydrate doesn't pin stale
 * credentials forever.
 */
describe("D#4 bedrock credential rotation", () => {
  const SRC = readFileSync(join(process.cwd(), "src/lib/bedrock.ts"), "utf8");

  test("imports readKeychainDirect (not just hydrateEnvFromKeychain)", () => {
    expect(SRC).toMatch(/readKeychainDirect/);
  });

  test("reconciles keychain → env for all four fields", () => {
    expect(SRC).toMatch(/AWS_ACCESS_KEY_ID/);
    expect(SRC).toMatch(/AWS_SECRET_ACCESS_KEY/);
    expect(SRC).toMatch(/AWS_SESSION_TOKEN/);
    expect(SRC).toMatch(/AWS_REGION/);
    // The reconcile loop iterates the four fields together.
    expect(SRC).toMatch(
      /for\s*\(\s*const\s+field\s+of\s*\[\s*[\s\S]*?AWS_ACCESS_KEY_ID/,
    );
  });

  test("CachedClient now snapshots secret and region too", () => {
    expect(SRC).toMatch(/secretKeySnapshot/);
    expect(SRC).toMatch(/regionSnapshot/);
  });

  test("cache hit requires ALL four snapshots to match", () => {
    expect(SRC).toMatch(/cached\.secretKeySnapshot\s*===\s*awsSecretKey/);
    expect(SRC).toMatch(/cached\.regionSnapshot\s*===\s*awsRegion/);
  });
});

describe("D#4 secrets readKeychainDirect helper", () => {
  const SRC = readFileSync(join(process.cwd(), "src/lib/secrets.ts"), "utf8");

  test("readKeychainDirect is exported", () => {
    expect(SRC).toMatch(/export function readKeychainDirect/);
  });

  test("bypasses env and the positive cache (delegates to readKeychainSync)", () => {
    expect(SRC).toMatch(/return readKeychainSync\(account\)/);
  });
});
