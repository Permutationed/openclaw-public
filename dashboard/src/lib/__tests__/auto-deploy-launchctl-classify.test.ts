// BUG_AUDIT #051 — classifyLaunchctlError must distinguish "service not
// loaded" from probe failures (timeout, permission, missing binary).

import { test, expect, describe } from "bun:test";
import { classifyLaunchctlError } from "../auto-deploy";

describe("classifyLaunchctlError — BUG_AUDIT #051", () => {
  test("stderr 'Could not find service ...' -> serviceNotLoaded", () => {
    const r = classifyLaunchctlError({
      stderr: 'Could not find service "ai.openclaw.auto-deploy" in domain for port',
      message: "Command failed",
    });
    expect(r.serviceNotLoaded).toBe(true);
    expect(r.text).toMatch(/Could not find service/);
  });

  test("exit code 113 alone -> serviceNotLoaded", () => {
    const r = classifyLaunchctlError({
      code: 113,
      stderr: "",
      message: "exit 113",
    });
    expect(r.serviceNotLoaded).toBe(true);
  });

  test("'service is not loaded' phrasing -> serviceNotLoaded", () => {
    const r = classifyLaunchctlError({
      stderr: "service is not loaded",
    });
    expect(r.serviceNotLoaded).toBe(true);
  });

  test("timeout (killed:true + SIGTERM) -> not paused, errorKind:timeout", () => {
    const r = classifyLaunchctlError({
      killed: true,
      signal: "SIGTERM",
      message: "Command timed out",
    });
    expect(r.serviceNotLoaded).toBe(false);
    expect(r.errorKind).toBe("timeout");
  });

  test("ENOENT (binary missing) -> not paused, errorKind:missing-binary", () => {
    const r = classifyLaunchctlError({
      code: "ENOENT",
      message: "spawn /bin/launchctl ENOENT",
    });
    expect(r.serviceNotLoaded).toBe(false);
    expect(r.errorKind).toBe("missing-binary");
  });

  test("EACCES -> not paused, errorKind:permission", () => {
    const r = classifyLaunchctlError({
      code: "EACCES",
      message: "permission denied",
    });
    expect(r.serviceNotLoaded).toBe(false);
    expect(r.errorKind).toBe("permission");
  });

  test("'permission denied' in message -> errorKind:permission", () => {
    const r = classifyLaunchctlError({
      message: "Permission denied accessing /bin/launchctl",
    });
    expect(r.serviceNotLoaded).toBe(false);
    expect(r.errorKind).toBe("permission");
  });

  test("unknown signal -> errorKind:killed", () => {
    const r = classifyLaunchctlError({
      signal: "SIGSEGV",
      message: "killed",
    });
    expect(r.serviceNotLoaded).toBe(false);
    expect(r.errorKind).toBe("killed");
  });

  test("opaque non-zero exit -> errorKind:unknown, not paused", () => {
    const r = classifyLaunchctlError({
      code: 7,
      stderr: "weird launchctl thing",
      message: "exit 7",
    });
    expect(r.serviceNotLoaded).toBe(false);
    expect(r.errorKind).toBe("unknown");
  });

  test("BUG_AUDIT regression: timeout no longer reports paused:true", () => {
    // Previously readLaunchctlState would return paused:true on any throw.
    // The classification step must produce serviceNotLoaded:false here so
    // readLaunchctlState produces paused:false + error:set.
    const r = classifyLaunchctlError({ killed: true, signal: "SIGTERM" });
    expect(r.serviceNotLoaded).toBe(false);
  });
});
