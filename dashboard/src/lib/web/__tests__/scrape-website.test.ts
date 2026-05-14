import { describe, test, expect } from "bun:test";
import { scrapeCompanyWebsite, htmlToText } from "@/lib/web/scrape-website";

function makeFetcher(map: Record<string, { status?: number; body?: string; throw?: boolean }>) {
  return async (url: string): Promise<Response> => {
    const entry = map[url];
    if (!entry) {
      return new Response("not found", { status: 404 });
    }
    if (entry.throw) throw new Error("network err");
    return new Response(entry.body ?? "", { status: entry.status ?? 200 });
  };
}

describe("htmlToText", () => {
  test("strips script, style, and tags; collapses whitespace", () => {
    const html =
      "<html><head><style>x{}</style><script>1</script></head>" +
      "<body><h1>Acme  Robotics</h1><p>We build\n robots.</p>" +
      "<!-- comment --></body></html>";
    const out = htmlToText(html);
    expect(out).toContain("Acme Robotics");
    expect(out).toContain("We build robots.");
    expect(out).not.toContain("<");
    expect(out).not.toContain("comment");
    expect(out).not.toContain("x{}");
  });
});

describe("scrapeCompanyWebsite", () => {
  test("fetches homepage and /about, concatenates extracted text", async () => {
    const fetcher = makeFetcher({
      "https://acme.com/": { body: "<html><body><h1>Acme Robotics</h1><p>Industrial robots.</p></body></html>" },
      "https://acme.com/about": { body: "<html><body><h2>Founded 2018</h2><p>We help factories.</p></body></html>" },
    });
    const r = await scrapeCompanyWebsite("acme.com", { fetcher });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Acme Robotics");
    expect(r.text).toContain("Founded 2018");
    expect(r.pagesFetched).toEqual(["https://acme.com/", "https://acme.com/about"]);
  });

  test("returns ok with just homepage when /about is 404", async () => {
    const fetcher = makeFetcher({
      "https://acme.com/": { body: "<html><body>Acme</body></html>" },
      "https://acme.com/about": { status: 404 },
    });
    const r = await scrapeCompanyWebsite("acme.com", { fetcher });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Acme");
    expect(r.pagesFetched).toEqual(["https://acme.com/"]);
  });

  test("returns ok=false when homepage fails", async () => {
    const fetcher = makeFetcher({
      "https://acme.com/": { throw: true },
      "https://acme.com/about": { status: 404 },
    });
    const r = await scrapeCompanyWebsite("acme.com", { fetcher });
    expect(r.ok).toBe(false);
    expect(r.text).toBe("");
  });

  test("trims output to the byte budget", async () => {
    const big = "x".repeat(20_000);
    const fetcher = makeFetcher({
      "https://acme.com/": { body: `<html><body>${big}</body></html>` },
      "https://acme.com/about": { status: 404 },
    });
    const r = await scrapeCompanyWebsite("acme.com", { fetcher });
    expect(r.text.length).toBeLessThanOrEqual(6_500);
  });

  test("returns ok=false when domain is empty or invalid", async () => {
    const fetcher = makeFetcher({});
    const r = await scrapeCompanyWebsite("", { fetcher });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/domain/i);
  });

  test("strips a `www.` prefix when normalizing the domain", async () => {
    const fetcher = makeFetcher({
      "https://acme.com/": { body: "<html><body>Acme</body></html>" },
      "https://acme.com/about": { status: 404 },
    });
    const r = await scrapeCompanyWebsite("www.acme.com", { fetcher });
    expect(r.pagesFetched).toEqual(["https://acme.com/"]);
  });
});
