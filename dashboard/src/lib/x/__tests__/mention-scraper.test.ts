import { describe, test, expect, beforeEach, mock } from "bun:test";

/**
 * Mock the Playwright helper before importing the scraper. Each test feeds
 * a fresh `evaluateBatches` queue so we can simulate scrolling through
 * multiple "pages" of results.
 */

type FakeMention = {
  tweetId: string;
  authorHandle: string;
  authorName: string;
  text: string;
  url: string;
  postedAt?: string;
};

let evaluateBatches: FakeMention[][] = [];
let evaluateCalls = 0;
let scrollEvalCalls = 0;
let gotoUrls: string[] = [];
let waitedSelectors: string[] = [];
let waitTimeouts: number[] = [];
let screenshotLabels: string[] = [];
let pageUrl = "https://x.com/notifications/mentions";
// When set, page.waitForSelector throws — used to drive the no-cards failure path.
let waitForSelectorShouldFail = false;

function makeFakePage() {
  // Stall detection looks at scrollY/scrollHeight returned by page.evaluate
  // when the call site passes a *function* (no args). The DOM-walk
  // evaluate call passes a function + args; we route by argument count.
  let scrollY = 0;
  let scrollHeight = 1000;
  return {
    setDefaultNavigationTimeout: () => {},
    goto: async (url: string) => {
      gotoUrls.push(url);
      return { status: () => 200 };
    },
    url: () => pageUrl,
    waitForSelector: async (sel: string) => {
      waitedSelectors.push(sel);
      if (waitForSelectorShouldFail) throw new Error("no cards");
    },
    waitForTimeout: async (ms: number) => {
      waitTimeouts.push(ms);
    },
    evaluate: async (...args: unknown[]) => {
      // Three evaluate shapes used by the scraper:
      //   1. extract: page.evaluate(fn, sel)   — 2 args, returns batch
      //   2. scrollY: page.evaluate(() => …)   — 1 arg, returns scroll state
      //   3. scrollBy: page.evaluate(() => …)  — 1 arg, no return needed
      if (args.length >= 2) {
        evaluateCalls += 1;
        const next = evaluateBatches.shift() ?? [];
        return next;
      }
      const src = String(args[0]);
      if (src.includes("scrollBy")) {
        scrollY += 100;
        scrollHeight += 100;
        return undefined;
      }
      scrollEvalCalls += 1;
      return { scrollY, scrollHeight };
    },
    screenshot: async () => undefined,
  };
}

let fakePage = makeFakePage();
let withXPageImpl = async <T>(fn: (p: unknown) => Promise<T>): Promise<T> => fn(fakePage);
let saveFailureScreenshotLabel: string | null = null;

mock.module("@/lib/x/playwright-driver-x", () => ({
  withXPage: <T>(fn: (p: unknown) => Promise<T>) => withXPageImpl(fn),
  saveFailureScreenshot: async (_p: unknown, label: string) => {
    saveFailureScreenshotLabel = label;
    screenshotLabels.push(label);
    return `/tmp/${label}.png`;
  },
}));

import { scrapeMentions, MentionScrapeError } from "../mention-scraper";

beforeEach(() => {
  evaluateBatches = [];
  evaluateCalls = 0;
  scrollEvalCalls = 0;
  gotoUrls = [];
  waitedSelectors = [];
  waitTimeouts = [];
  screenshotLabels = [];
  saveFailureScreenshotLabel = null;
  pageUrl = "https://x.com/notifications/mentions";
  waitForSelectorShouldFail = false;
  fakePage = makeFakePage();
  withXPageImpl = async <T>(fn: (p: unknown) => Promise<T>): Promise<T> => fn(fakePage);
});

describe("scrapeMentions", () => {
  test("navigates to the mentions URL", async () => {
    evaluateBatches = [[]];
    await scrapeMentions({ limit: 1 });
    expect(gotoUrls).toEqual(["https://x.com/notifications/mentions"]);
  });

  test("returns parsed MentionEvent objects with ULID-style ids and capturedAt", async () => {
    evaluateBatches = [
      [
        {
          tweetId: "111",
          authorHandle: "alice",
          authorName: "Alice",
          text: "@you hey",
          url: "https://x.com/alice/status/111",
          postedAt: "2026-05-04T12:00:00.000Z",
        },
        {
          tweetId: "112",
          authorHandle: "bob",
          authorName: "Bob",
          text: "@you sup",
          url: "https://x.com/bob/status/112",
          // postedAt missing on purpose: ensures undefined survives.
        },
      ],
    ];
    const t0 = Date.now();
    const out = await scrapeMentions({ limit: 10 });
    expect(out).toHaveLength(2);
    expect(out[0].tweetId).toBe("111");
    expect(out[0].authorHandle).toBe("alice");
    expect(out[0].authorName).toBe("Alice");
    expect(out[0].text).toBe("@you hey");
    expect(out[0].url).toBe("https://x.com/alice/status/111");
    expect(out[0].postedAt).toBe("2026-05-04T12:00:00.000Z");
    // capturedAt must be a fresh ISO timestamp.
    const captured = Date.parse(out[0].capturedAt);
    expect(captured).toBeGreaterThanOrEqual(t0);
    // Each id should be a non-empty string and unique.
    expect(typeof out[0].id).toBe("string");
    expect(out[0].id.length).toBeGreaterThan(8);
    expect(out[0].id).not.toBe(out[1].id);
    // postedAt missing must surface as undefined, not a string.
    expect(out[1].postedAt).toBeUndefined();
  });

  test("stops at sinceTweetId — does not include it or anything after it", async () => {
    evaluateBatches = [
      [
        {
          tweetId: "200",
          authorHandle: "a",
          authorName: "A",
          text: "first",
          url: "https://x.com/a/status/200",
        },
        {
          tweetId: "199",
          authorHandle: "b",
          authorName: "B",
          text: "the anchor",
          url: "https://x.com/b/status/199",
        },
        {
          tweetId: "198",
          authorHandle: "c",
          authorName: "C",
          text: "should not appear",
          url: "https://x.com/c/status/198",
        },
      ],
    ];
    const out = await scrapeMentions({ sinceTweetId: "199" });
    expect(out.map((m) => m.tweetId)).toEqual(["200"]);
  });

  test("respects limit", async () => {
    evaluateBatches = [
      [
        {
          tweetId: "1",
          authorHandle: "a",
          authorName: "A",
          text: "x",
          url: "https://x.com/a/status/1",
        },
        {
          tweetId: "2",
          authorHandle: "a",
          authorName: "A",
          text: "y",
          url: "https://x.com/a/status/2",
        },
        {
          tweetId: "3",
          authorHandle: "a",
          authorName: "A",
          text: "z",
          url: "https://x.com/a/status/3",
        },
      ],
    ];
    const out = await scrapeMentions({ limit: 2 });
    expect(out).toHaveLength(2);
    expect(out.map((m) => m.tweetId)).toEqual(["1", "2"]);
  });

  test("dedupes across scroll batches", async () => {
    evaluateBatches = [
      [
        {
          tweetId: "10",
          authorHandle: "a",
          authorName: "A",
          text: "first",
          url: "https://x.com/a/status/10",
        },
      ],
      [
        // Repeat 10 (virtualized re-render), plus a new card 11.
        {
          tweetId: "10",
          authorHandle: "a",
          authorName: "A",
          text: "first",
          url: "https://x.com/a/status/10",
        },
        {
          tweetId: "11",
          authorHandle: "b",
          authorName: "B",
          text: "second",
          url: "https://x.com/b/status/11",
        },
      ],
    ];
    const out = await scrapeMentions({ limit: 10 });
    expect(out.map((m) => m.tweetId)).toEqual(["10", "11"]);
  });

  test("throws MentionScrapeError when no cards appear within timeout", async () => {
    waitForSelectorShouldFail = true;
    let caught: unknown;
    try {
      await scrapeMentions();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MentionScrapeError);
    expect((caught as MentionScrapeError).screenshotPath).toBe(
      `/tmp/${saveFailureScreenshotLabel}.png`,
    );
    expect(screenshotLabels.length).toBeGreaterThan(0);
  });
});
