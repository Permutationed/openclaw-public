import { describe, test, expect } from "bun:test";
import { scrapeProfileWithPage, type ScrapePage } from "@/lib/linkedin-bot/profile-scrape";

function fakePage(opts: {
  url?: string;
  bodyText?: string;
  mainText?: string;
  goto?: () => Promise<void>;
}): ScrapePage {
  return {
    url: () => opts.url ?? "https://www.linkedin.com/in/jane",
    setDefaultNavigationTimeout: () => undefined,
    goto: opts.goto ?? (async () => undefined),
    waitForTimeout: async () => undefined,
    waitForSelector: async () => undefined,
    evaluate: (async () => opts.bodyText ?? "") as ScrapePage["evaluate"],
    locator: () => ({
      innerText: async () => opts.mainText ?? "",
    }),
  };
}

describe("scrapeProfileWithPage", () => {
  test("returns the main text on success", async () => {
    const r = await scrapeProfileWithPage(
      fakePage({ mainText: "Jane Doe\nFounder at Acme\n…" }),
      "https://www.linkedin.com/in/jane",
    );
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Jane Doe");
    expect(r.cooldown).toBeUndefined();
  });

  test("trims text to 8KB", async () => {
    const big = "x".repeat(20000);
    const r = await scrapeProfileWithPage(
      fakePage({ mainText: big }),
      "https://www.linkedin.com/in/jane",
    );
    expect(r.text.length).toBeLessThanOrEqual(8192);
  });

  test("detects authwall and returns ok=false with cooldown", async () => {
    const r = await scrapeProfileWithPage(
      fakePage({ url: "https://www.linkedin.com/authwall?…" }),
      "https://www.linkedin.com/in/jane",
    );
    expect(r.ok).toBe(false);
    expect(r.cooldown?.reason).toBe("checkpoint");
  });

  test("detects rate-limit body text", async () => {
    const r = await scrapeProfileWithPage(
      fakePage({ bodyText: "Please slow down — you're going too fast." }),
      "https://www.linkedin.com/in/jane",
    );
    expect(r.ok).toBe(false);
    expect(r.cooldown?.reason).toBe("burst_throttle");
  });

  test("returns ok=false with note when navigation throws", async () => {
    const r = await scrapeProfileWithPage(
      fakePage({ goto: async () => { throw new Error("net err"); } }),
      "https://www.linkedin.com/in/jane",
    );
    expect(r.ok).toBe(false);
    expect(r.note).toContain("net err");
  });
});
