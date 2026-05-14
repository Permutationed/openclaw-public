import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizeErrorMessage, AutoDeployError } from "../auto-deploy";

describe("sanitizeErrorMessage", () => {
  test("redacts OPENCLAW_TOKEN values", () => {
    const dirty = "spawn ENOENT: env { OPENCLAW_TOKEN=hunter2 PATH=/usr/bin }";
    expect(sanitizeErrorMessage(dirty)).not.toContain("hunter2");
    expect(sanitizeErrorMessage(dirty)).toContain("OPENCLAW_TOKEN=<redacted>");
  });

  test("redacts AWS secret access key", () => {
    const dirty = "AWS_SECRET_ACCESS_KEY=AKIAdeadbeefdeadbeef and more";
    const out = sanitizeErrorMessage(dirty);
    expect(out).toContain("<redacted>");
    expect(out).not.toContain("AKIAdeadbeefdeadbeef");
  });

  test("redacts Bearer tokens", () => {
    const dirty = "curl ... Authorization: Bearer abcdef0123456789==";
    expect(sanitizeErrorMessage(dirty)).toContain("Bearer <redacted>");
    expect(sanitizeErrorMessage(dirty)).not.toContain("abcdef0123456789==");
  });

  test("passes through harmless content unchanged", () => {
    const ok = "launchctl bootout: no such service loaded";
    expect(sanitizeErrorMessage(ok)).toBe(ok);
  });

  test("handles empty input", () => {
    expect(sanitizeErrorMessage("")).toBe("");
  });

  // Cover JSON/YAML/quoted env shapes (`KEY="v"`, `"KEY":"v"`, etc.) so secrets in any common shape are redacted.
  describe("covers JSON/YAML/quoted env shapes", () => {
    test("KEY=\"value\" (quoted shell) is fully redacted (no trailing token leak)", () => {
      const dirty = `OPENCLAW_TOKEN="hunter2-secret-leaks"`;
      const out = sanitizeErrorMessage(dirty);
      expect(out).not.toContain("hunter2-secret-leaks");
      expect(out).toContain("OPENCLAW_TOKEN=<redacted>");
    });

    test("KEY='value' (single-quoted) is redacted", () => {
      const dirty = `OPENCLAW_TOKEN='single-quoted-secret'`;
      const out = sanitizeErrorMessage(dirty);
      expect(out).not.toContain("single-quoted-secret");
      expect(out).toContain("OPENCLAW_TOKEN=<redacted>");
    });

    test("KEY = value (whitespace around equals) is redacted", () => {
      const dirty = `OPENCLAW_TOKEN = spaced-secret`;
      const out = sanitizeErrorMessage(dirty);
      expect(out).not.toContain("spaced-secret");
      expect(out).toContain("OPENCLAW_TOKEN=<redacted>");
    });

    test('JSON form "KEY":"value" is redacted', () => {
      const dirty = `Error: env dump { "OPENCLAW_TOKEN":"json-leak-blob" }`;
      const out = sanitizeErrorMessage(dirty);
      expect(out).not.toContain("json-leak-blob");
      expect(out).toContain('"OPENCLAW_TOKEN":"<redacted>"');
    });

    test('JSON-spaced "KEY": "value" is redacted', () => {
      const dirty = `{ "LAMBDA_API_KEY": "spaced-json-leak" }`;
      const out = sanitizeErrorMessage(dirty);
      expect(out).not.toContain("spaced-json-leak");
      expect(out).toContain("<redacted>");
    });

    test("YAML form KEY: value (bare) is redacted", () => {
      const dirty = `env:\nOPENCLAW_TOKEN: yaml-bare-leak\nPATH: /usr/bin`;
      const out = sanitizeErrorMessage(dirty);
      expect(out).not.toContain("yaml-bare-leak");
      expect(out).toContain("OPENCLAW_TOKEN: <redacted>");
      // Non-sensitive PATH must stay intact.
      expect(out).toContain("PATH: /usr/bin");
    });

    test('YAML-quoted KEY: "value" is redacted', () => {
      const dirty = `OPENCLAW_TOKEN: "yaml-quoted-leak"`;
      const out = sanitizeErrorMessage(dirty);
      expect(out).not.toContain("yaml-quoted-leak");
      expect(out).toContain("<redacted>");
    });

    test("APPROVAL_BRIDGE_TOKEN in JSON form is redacted (regression for the actual leak path)", () => {
      const dirty = `bridge auth log: {"APPROVAL_BRIDGE_TOKEN":"abc-bridge-secret"}`;
      const out = sanitizeErrorMessage(dirty);
      expect(out).not.toContain("abc-bridge-secret");
    });

    test("multiple KEYs in one message are all redacted in a single pass", () => {
      const dirty = [
        `OPENCLAW_TOKEN=oc-leak-1`,
        `LAMBDA_API_KEY="la-leak-2"`,
        `{"AWS_SECRET_ACCESS_KEY":"aws-leak-3"}`,
        `ANTHROPIC_API_KEY: ant-leak-4`,
      ].join("\n");
      const out = sanitizeErrorMessage(dirty);
      expect(out).not.toContain("oc-leak-1");
      expect(out).not.toContain("la-leak-2");
      expect(out).not.toContain("aws-leak-3");
      expect(out).not.toContain("ant-leak-4");
    });

    test("does not redact non-sensitive keys with similar shape", () => {
      const ok = `PATH="/usr/bin" HOME="/Users/x" PORT=18790 USER_ID=joshua`;
      const out = sanitizeErrorMessage(ok);
      expect(out).toBe(ok);
    });
  });
});

describe("AutoDeployError", () => {
  test("preserves safeMessage and kind", () => {
    const err = new AutoDeployError("no-such-service", "already not loaded");
    expect(err.safeMessage).toBe("already not loaded");
    expect(err.kind).toBe("no-such-service");
    expect(err.name).toBe("AutoDeployError");
  });
});

describe("LaunchAgent state guards", () => {
  const SRC = readFileSync(join(process.cwd(), "src/lib/auto-deploy.ts"), "utf8");

  test("status includes whether the auto-deploy plist exists", () => {
    expect(SRC).toMatch(/plistPresent:\s*boolean/);
    expect(SRC).toMatch(/fs\.access\(plistPath\)/);
    expect(SRC).toMatch(/return\s+{\s*installed:\s*false,\s*paused:\s*true,\s*plistPresent,/s);
  });

  test("resume is idempotent and reports a missing installer distinctly", () => {
    expect(SRC).toMatch(/if\s*\(\s*current\.installed\s*\)\s*return/);
    expect(SRC).toMatch(/if\s*\(\s*!current\.plistPresent\s*\)/);
    expect(SRC).toContain("run dashboard/scripts/install-auto-deploy.sh first");
  });
});
