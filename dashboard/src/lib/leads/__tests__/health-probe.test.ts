import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseProbeOutput } from "../health-probe";

describe("parseProbeOutput", () => {
  it("returns ok for OK_CLASSIC", () => {
    expect(parseProbeOutput("OK_CLASSIC\n")).toEqual({ ok: true });
  });
  it("returns failure with reason for FAIL", () => {
    expect(parseProbeOutput("FAIL Microsoft Outlook got an error: blah\n")).toEqual({
      ok: false,
      reason: "FAIL Microsoft Outlook got an error: blah",
    });
  });
  it("treats unexpected output as not classic", () => {
    expect(parseProbeOutput("garbage")).toEqual({ ok: false, reason: "unexpected probe output: garbage" });
  });
  it("trims surrounding whitespace before classifying", () => {
    expect(parseProbeOutput("   OK_CLASSIC   ")).toEqual({ ok: true });
  });
});

describe("PROBE_SCRIPT (BUG: created+deleted real draft message)", () => {
  it("does not create or delete an outgoing message", () => {
    // Read source so we don't depend on whether the constant is exported.
    const src = readFileSync(
      join(__dirname, "../health-probe.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/make new outgoing message/);
    expect(src).not.toMatch(/delete m/);
    // The replacement is read-only account enumeration through Outlook's
    // concrete account classes. Generic account terminology is invalid in
    // current Outlook.
    expect(src).toMatch(/exchange accounts/);
    expect(src).toMatch(/imap accounts/);
    expect(src).toMatch(/pop accounts/);
    expect(src).not.toMatch(/mail accounts/);
  });
});
