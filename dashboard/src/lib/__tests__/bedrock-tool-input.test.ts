// BUG_AUDIT #050 — Bedrock tool inputs that aren't a non-array object must
// be rejected (normalized to {} with inputMalformed:true), not passed
// verbatim to the tool dispatcher.

import { test, expect, describe } from "bun:test";
import { buildBedrockToolCall } from "../bedrock";

describe("buildBedrockToolCall — BUG_AUDIT #050 input shape", () => {
  test("plain object input is preserved", () => {
    const tc = buildBedrockToolCall("id1", "search_kb", { q: "foo", limit: 10 });
    expect(tc.id).toBe("id1");
    expect(tc.name).toBe("search_kb");
    expect(tc.args).toEqual({ q: "foo", limit: 10 });
    expect(tc.rawArgs).toBe('{"q":"foo","limit":10}');
    expect(tc.inputMalformed).toBeUndefined();
  });

  test("nested object input is preserved", () => {
    const input = { a: 1, nested: { b: [1, 2] } };
    const tc = buildBedrockToolCall("id2", "tool", input);
    expect(tc.args).toEqual(input);
    expect(tc.inputMalformed).toBeUndefined();
  });

  test("string input is rejected -> args:{} + inputMalformed:true", () => {
    const tc = buildBedrockToolCall("id3", "search_kb", "literal string");
    expect(tc.args).toEqual({});
    expect(tc.inputMalformed).toBe(true);
    expect(tc.rawArgs).toContain("literal string");
  });

  test("number input is rejected", () => {
    const tc = buildBedrockToolCall("id4", "search_kb", 42);
    expect(tc.args).toEqual({});
    expect(tc.inputMalformed).toBe(true);
    expect(tc.rawArgs).toBe("42");
  });

  test("array input is rejected (audit explicitly calls out arrays)", () => {
    const tc = buildBedrockToolCall("id5", "tool", [1, 2, 3]);
    expect(tc.args).toEqual({});
    expect(tc.inputMalformed).toBe(true);
    expect(tc.rawArgs).toBe("[1,2,3]");
  });

  test("null input is rejected", () => {
    const tc = buildBedrockToolCall("id6", "tool", null);
    expect(tc.args).toEqual({});
    expect(tc.inputMalformed).toBe(true);
  });

  test("undefined input is rejected", () => {
    const tc = buildBedrockToolCall("id7", "tool", undefined);
    expect(tc.args).toEqual({});
    expect(tc.inputMalformed).toBe(true);
  });

  test("boolean input is rejected", () => {
    const tc = buildBedrockToolCall("id8", "tool", true);
    expect(tc.args).toEqual({});
    expect(tc.inputMalformed).toBe(true);
  });

  test("empty object is accepted (legitimate no-arg tool call)", () => {
    const tc = buildBedrockToolCall("id9", "ping", {});
    expect(tc.args).toEqual({});
    expect(tc.inputMalformed).toBeUndefined();
  });
});
