import { test, expect, describe } from "vitest";
import { resolveTweetTarget } from "../x-browser-delete";

describe("resolveTweetTarget — BUG-A2-17 URL hostname guard", () => {
  test("accepts canonical x.com status URL", () => {
    const r = resolveTweetTarget({ tweetUrl: "https://x.com/josh/status/1234567890" });
    expect(r).not.toBeNull();
    expect(r?.tweetId).toBe("1234567890");
    expect(r?.url).toContain("/status/1234567890");
  });

  test("accepts twitter.com URL and rebuilds canonical", () => {
    const r = resolveTweetTarget({ tweetUrl: "https://twitter.com/josh/status/9999" });
    expect(r?.tweetId).toBe("9999");
  });

  test("accepts numeric tweetId", () => {
    const r = resolveTweetTarget({ tweetId: "42" });
    expect(r?.tweetId).toBe("42");
  });

  test("BUG-A2-17: rejects URL with x.com pattern in path of foreign host", () => {
    expect(
      resolveTweetTarget({
        tweetUrl: "https://evil.example/?next=https://x.com/josh/status/123",
      }),
    ).toBeNull();
  });

  test("BUG-A2-17: rejects URL with x.com pattern as query value", () => {
    expect(
      resolveTweetTarget({
        tweetUrl: "https://evil.example/x.com/josh/status/123",
      }),
    ).toBeNull();
  });

  test("rejects garbage", () => {
    expect(resolveTweetTarget({ tweetUrl: "not-a-url" })).toBeNull();
  });

  test("rejects x.com URL with no /status/ID path", () => {
    expect(resolveTweetTarget({ tweetUrl: "https://x.com/josh" })).toBeNull();
  });

  test("rejects javascript: scheme", () => {
    expect(
      resolveTweetTarget({ tweetUrl: "javascript://x.com/josh/status/1" }),
    ).toBeNull();
  });

  test("rejects empty input", () => {
    expect(resolveTweetTarget({})).toBeNull();
  });
});
