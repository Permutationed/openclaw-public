import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { getSecret, invalidateSecretCache } from "../secrets";

const ENV_KEY = "TEST_SECRET_FOO";

describe("getSecret env-precedence regression", () => {
  beforeEach(() => {
    delete process.env[ENV_KEY];
    invalidateSecretCache("TEST_SECRET_ACCOUNT");
  });
  afterEach(() => {
    delete process.env[ENV_KEY];
    invalidateSecretCache("TEST_SECRET_ACCOUNT");
  });

  test("env wins over keychain (env value returned without checking cache)", () => {
    process.env[ENV_KEY] = "from-env";
    const v = getSecret("TEST_SECRET_ACCOUNT", ENV_KEY);
    expect(v).toBe("from-env");
  });

  test("env change after first call is observed immediately", () => {
    process.env[ENV_KEY] = "first";
    expect(getSecret("TEST_SECRET_ACCOUNT", ENV_KEY)).toBe("first");
    process.env[ENV_KEY] = "second";
    expect(getSecret("TEST_SECRET_ACCOUNT", ENV_KEY)).toBe("second");
  });

  test("returns null when neither env nor keychain has the value", () => {
    // Best-effort: a real `security` keychain query for the synthetic
    // account name will fail and the result will be null.
    const v = getSecret("TEST_SECRET_ACCOUNT", ENV_KEY);
    expect(v === null || v === undefined).toBe(true);
  });
});
