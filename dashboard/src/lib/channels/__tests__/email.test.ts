import { describe, expect, test } from "bun:test";
import {
  __buildSaveDraftScriptForTests,
  __buildSendScriptForTests,
  validateOutlookEmailInput,
} from "../email";

describe("validateOutlookEmailInput", () => {
  test("accepts a minimal valid payload", () => {
    const result = validateOutlookEmailInput({
      to: ["owner@astraea.example"],
      subject: "hello",
      body: "body",
    });

    expect(result.ok).toBe(true);
    expect(result.value?.to).toEqual(["owner@astraea.example"]);
    expect(result.value?.cc).toEqual([]);
    expect(result.value?.bcc).toEqual([]);
  });

  test("requires at least one recipient", () => {
    const result = validateOutlookEmailInput({
      to: [],
      subject: "hello",
      body: "body",
    });

    expect(result).toEqual({ ok: false, error: "to required" });
  });

  test("rejects invalid email addresses", () => {
    const result = validateOutlookEmailInput({
      to: ["not-email"],
      subject: "hello",
      body: "body",
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("invalid email");
  });

  test("rejects control characters", () => {
    const result = validateOutlookEmailInput({
      to: ["owner@astraea.example"],
      subject: "bad\u0000subject",
      body: "body",
    });

    expect(result).toEqual({
      ok: false,
      error: "subject contains control characters",
    });
  });

  test("allows ordinary body whitespace but enforces the 1 MB cap", () => {
    const whitespace = validateOutlookEmailInput({
      to: ["owner@astraea.example"],
      subject: "hello",
      body: "line one\nline two\tok",
    });
    expect(whitespace.ok).toBe(true);

    const tooLarge = validateOutlookEmailInput({
      to: ["owner@astraea.example"],
      subject: "hello",
      body: "x".repeat(1024 * 1024 + 1),
    });
    expect(tooLarge).toEqual({ ok: false, error: "body exceeds 1 MB" });
  });
});

describe("Outlook AppleScript builders", () => {
  test("selects the requested Outlook account without assigning it as sender", () => {
    const payload = {
      to: ["owner@astraea.example"],
      cc: [],
      bcc: [],
      subject: "hello",
      body: "body",
      fromAccount: "owner@astraea.example",
    };

    for (const script of [
      __buildSendScriptForTests(payload),
      __buildSaveDraftScriptForTests(payload),
    ]) {
      expect(script).toContain("set account of theMessage to acct");
      expect(script).not.toContain("set sender of theMessage to acct");
      expect(script).toContain("openclaw-from-account-not-found:");
    }
  });

  test("draft builder moves the outgoing message into Outlook Drafts", () => {
    const script = __buildSaveDraftScriptForTests({
      to: ["owner@astraea.example"],
      cc: [],
      bcc: [],
      subject: "hello",
      body: "body",
    });

    expect(script).toContain("move theMessage to drafts");
    expect(script).not.toContain("save theMessage");
  });
});
