// dashboard/src/lib/leads/__tests__/inbox-reader.test.ts
import { describe, it, expect } from "vitest";
import { parseInboxJson, sanitizeBody, __buildReaderScriptForTests } from "../inbox-reader";

describe("parseInboxJson", () => {
  it("parses well-formed JSON output", () => {
    const json = JSON.stringify([
      {
        id: "abc",
        threadId: "thr1",
        receivedAt: "2026-05-01T10:00:00Z",
        fromName: "Joe",
        fromEmail: "joe@x.com",
        toEmails: ["owner@astraea.example"],
        subject: "hi",
        bodyText: "hello there",
      },
    ]);
    const out = parseInboxJson(json);
    expect(out.length).toBe(1);
    expect(out[0].fromEmail).toBe("joe@x.com");
    expect(out[0].toEmails).toEqual(["owner@astraea.example"]);
  });

  it("rejects non-array input", () => {
    expect(() => parseInboxJson('{"not":"array"}')).toThrow(/expected array/);
  });

  it("skips entries missing required fields", () => {
    const json = JSON.stringify([
      { id: "ok", threadId: null, receivedAt: "2026-05-01T10:00:00Z", fromName: "x", fromEmail: "x@y.com", toEmails: [], subject: "s", bodyText: "b" },
      { id: "bad" }, // missing fields
    ]);
    expect(parseInboxJson(json).length).toBe(1);
  });

  it("rejects oversized stdout before parse (BUG: no pre-parse size guard)", () => {
    // Build a string larger than the cap with valid array structure to
    // ensure rejection happens at the size check, not at JSON.parse.
    const big = "x".repeat(8 * 1024 * 1024 + 100);
    expect(() => parseInboxJson(big)).toThrow(/too large/);
  });
});

describe("sanitizeBody", () => {
  it("collapses HTML entities and tags", () => {
    expect(sanitizeBody("<p>hello&nbsp;there</p>")).toBe("hello there");
  });
  it("strips zero-width chars", () => {
    expect(sanitizeBody("hi​there")).toBe("hithere");
  });
  it("truncates >32k chars", () => {
    const big = "a".repeat(40000);
    expect(sanitizeBody(big).length).toBeLessThanOrEqual(32000);
  });
  it("normalizes CRLF to LF", () => {
    expect(sanitizeBody("a\r\nb")).toBe("a\nb");
  });
});

describe("isoFromDate (B-3) — built script emits local UTC offset, not bare Z", () => {
  it("script no longer hard-codes a trailing Z on local clock components", () => {
    const script = __buildReaderScriptForTests(null, 10);
    // Old behavior concatenated `& "Z"` at the end of isoFromDate.
    // The new isoFromDate uses `time to GMT` to derive the offset,
    // so the script must (a) reference time to GMT, and (b) NOT emit
    // a literal `& "Z"` tail.
    expect(script).toContain("time to GMT");
    expect(script).not.toMatch(/\&\s*"Z"\s*\nend isoFromDate/);
  });
});

describe("isoToPivot (B-6) — UTC watermark must not be misread as local time", () => {
  it("script offsets the parsed pivot by (time to GMT) so UTC fields stay UTC", () => {
    const script = __buildReaderScriptForTests("2026-05-04T16:00:00Z", 10);
    // The fix re-anchors the pivot to UTC by adding (time to GMT) to
    // the locally-built date. Without this, on a UTC-7 machine the
    // 16:00:00Z watermark would land at 23:00:00Z and the sweep would
    // skip an hour of mail per offset hour.
    expect(script).toMatch(/isoToPivot[\s\S]*set d to d \+ \(time to GMT\)[\s\S]*end isoToPivot/);
  });
});
