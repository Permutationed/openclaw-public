import { describe, expect, test } from "bun:test";
import { fetchTweetContext } from "../oembed";

describe("fetchTweetContext (BUG #39 medium host validation)", () => {
  // The function makes a network call only after the host check passes.
  // We rely on the host check returning null (not throwing or fetching)
  // for non-twitter hosts, so these tests don't need network.

  test("rejects non-twitter host immediately (no fetch)", async () => {
    const r = await fetchTweetContext("https://attacker.com/i/web/status/1");
    expect(r).toBeNull();
  });

  test("rejects URL that isn't HTTP/HTTPS", async () => {
    const r = await fetchTweetContext("ftp://twitter.com/user/status/1");
    expect(r).toBeNull();
  });

  test("rejects malformed URL", async () => {
    const r = await fetchTweetContext("not-a-url");
    expect(r).toBeNull();
  });

  test("rejects look-alike host (twit ter dot com  fake)", async () => {
    const r = await fetchTweetContext("https://twiitter.com/user/status/1");
    expect(r).toBeNull();
  });

  // Note: we don't test the "accepts twitter.com" path because it would
  // hit publish.twitter.com over the network in a unit test. The host
  // check is the load-bearing assertion for the prompt-injection fix.
});
