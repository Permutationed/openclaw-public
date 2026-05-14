import { describe, test, expect } from "bun:test";
import { authorHandleFromUrl, tweetIdFromUrl } from "../x";

describe("tweetIdFromUrl — accepted forms", () => {
  test("standard /<handle>/status/<id>", () => {
    expect(tweetIdFromUrl("https://x.com/jack/status/20")).toBe("20");
  });
  test("twitter.com host", () => {
    expect(tweetIdFromUrl("https://twitter.com/jack/status/20")).toBe("20");
  });
  test("www.x.com host", () => {
    expect(tweetIdFromUrl("https://www.x.com/jack/status/123456789")).toBe("123456789");
  });
  test("mobile.twitter.com host", () => {
    expect(tweetIdFromUrl("https://mobile.twitter.com/jack/status/20")).toBe("20");
  });
  test("/i/status/<id> form", () => {
    expect(tweetIdFromUrl("https://x.com/i/status/1234567890")).toBe("1234567890");
  });
  test("/i/web/status/<id> form (BUG-A1-11)", () => {
    expect(tweetIdFromUrl("https://x.com/i/web/status/1234567890")).toBe(
      "1234567890",
    );
  });
  test("with query params", () => {
    expect(
      tweetIdFromUrl("https://x.com/jack/status/20?ref=share&s=1"),
    ).toBe("20");
  });
  test("with fragment", () => {
    expect(tweetIdFromUrl("https://x.com/jack/status/20#m")).toBe("20");
  });
});

describe("tweetIdFromUrl — rejected forms", () => {
  test("not a URL", () => {
    expect(tweetIdFromUrl("not a url")).toBeNull();
  });
  test("wrong host", () => {
    expect(tweetIdFromUrl("https://google.com/jack/status/20")).toBeNull();
  });
  test("missing /status/ segment", () => {
    expect(tweetIdFromUrl("https://x.com/jack/profile")).toBeNull();
  });
  test("status ID is non-numeric", () => {
    expect(tweetIdFromUrl("https://x.com/jack/status/abc")).toBeNull();
  });
  test("status with no id segment after", () => {
    expect(tweetIdFromUrl("https://x.com/jack/status/")).toBeNull();
  });
});

describe("authorHandleFromUrl — handle extraction", () => {
  test("returns handle from /<handle>/status/<id>", () => {
    expect(authorHandleFromUrl("https://x.com/karpathy/status/20")).toBe(
      "karpathy",
    );
  });
  test("returns null for /i/status/<id> (no real handle) — BUG-A1-7", () => {
    expect(authorHandleFromUrl("https://x.com/i/status/123")).toBeNull();
  });
  test("returns null for /i/web/status/<id>", () => {
    expect(authorHandleFromUrl("https://x.com/i/web/status/123")).toBeNull();
  });
  test("returns null for other reserved segments", () => {
    expect(authorHandleFromUrl("https://x.com/intent/tweet")).toBeNull();
    expect(authorHandleFromUrl("https://x.com/compose/post")).toBeNull();
    expect(authorHandleFromUrl("https://x.com/home")).toBeNull();
  });
  test("lowercases the handle for canonical comparison", () => {
    expect(authorHandleFromUrl("https://x.com/Karpathy/status/20")).toBe(
      "karpathy",
    );
  });
  test("returns null for invalid URL", () => {
    expect(authorHandleFromUrl("not a url")).toBeNull();
  });
});
