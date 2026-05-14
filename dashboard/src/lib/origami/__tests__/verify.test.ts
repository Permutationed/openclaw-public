import { describe, test, expect } from "vitest";
import { headCheckDomain, compareCrossVerification } from "../verify";

function fakeFetch(plan: Array<{ status: number; headers?: Record<string, string> } | "throw" | "abort">): typeof fetch {
  let i = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const step = plan[i++];
    if (step === "throw") throw new Error("network down");
    if (step === "abort") {
      // Mimic an aborted fetch: throw an AbortError.
      const err = new Error("aborted") as Error & { name: string };
      err.name = "AbortError";
      throw err;
    }
    return new Response(null, {
      status: step.status,
      headers: step.headers ?? {},
    });
  }) as typeof fetch;
}

describe("headCheckDomain", () => {
  test("200 → ok=true", async () => {
    const r = await headCheckDomain("example.com", { fetchImpl: fakeFetch([{ status: 200 }]) });
    expect(r).toEqual({ ok: true, status: 200, finalUrl: "https://example.com" });
  });

  test("301 redirect is not followed → ok=true on original URL", async () => {
    const r = await headCheckDomain("example.com", {
      fetchImpl: fakeFetch([
        { status: 301, headers: { location: "https://www.example.com/" } },
        { status: 200 },
      ]),
    });
    expect(r.ok).toBe(true);
    expect(r.status).toBe(301);
    expect(r.finalUrl).toBe("https://example.com");
  });

  test("404 → ok=false (with status)", async () => {
    const r = await headCheckDomain("missing.example", { fetchImpl: fakeFetch([{ status: 404 }]) });
    expect(r).toEqual({ ok: false, status: 404, finalUrl: "https://missing.example" });
  });

  test("network error → ok=false, status=null", async () => {
    const r = await headCheckDomain("nodns.example", { fetchImpl: fakeFetch(["throw"]) });
    expect(r).toEqual({ ok: false, status: null, finalUrl: "https://nodns.example" });
  });

  test("redirect (3xx) treated as ok without following (A2.8 SSRF fix)", async () => {
    const r = await headCheckDomain("loopy.example", {
      fetchImpl: fakeFetch([
        { status: 301, headers: { location: "https://a.example" } },
      ]),
    });
    // A2.8: We no longer follow redirects at all. 3xx means "web presence
    // exists" so it returns ok=true without following the Location header.
    expect(r.ok).toBe(true);
    expect(r.status).toBe(301);
  });
});

describe("compareCrossVerification", () => {
  test("match: same URL + same name", () => {
    const r = compareCrossVerification(
      { firstName: "Jane", lastName: "Doe", linkedinUrl: "https://www.linkedin.com/in/jane-doe" },
      { firstName: "Jane", lastName: "Doe", linkedinUrl: "https://www.linkedin.com/in/jane-doe" },
    );
    expect(r.outcome).toBe("match");
    expect(r.primaryUrl).toBe("https://www.linkedin.com/in/jane-doe");
  });

  test("match: ignores www and trailing slash differences", () => {
    const r = compareCrossVerification(
      { firstName: "Jane", lastName: "Doe", linkedinUrl: "https://linkedin.com/in/jane-doe/" },
      { firstName: "Jane", lastName: "Doe", linkedinUrl: "https://www.linkedin.com/in/jane-doe" },
    );
    expect(r.outcome).toBe("match");
  });

  test("conflict: different URLs", () => {
    const r = compareCrossVerification(
      { firstName: "Jane", lastName: "Doe", linkedinUrl: "https://www.linkedin.com/in/jane-doe" },
      { firstName: "Jane", lastName: "Doe", linkedinUrl: "https://www.linkedin.com/in/jane-doe-2" },
    );
    expect(r.outcome).toBe("conflict");
    expect(r.primaryUrl).toBe("https://www.linkedin.com/in/jane-doe");
    expect(r.secondaryUrl).toBe("https://www.linkedin.com/in/jane-doe-2");
  });

  test("missing: cross-verify returned no URL", () => {
    const r = compareCrossVerification(
      { firstName: "Jane", lastName: "Doe", linkedinUrl: "https://www.linkedin.com/in/jane-doe" },
      { firstName: null, lastName: null, linkedinUrl: null },
    );
    expect(r.outcome).toBe("missing");
    expect(r.primaryUrl).toBe("https://www.linkedin.com/in/jane-doe");
  });

  test("skipped: initial had no URL", () => {
    const r = compareCrossVerification(
      { firstName: "Jane", lastName: "Doe", linkedinUrl: null },
      { firstName: "Jane", lastName: "Doe", linkedinUrl: "https://www.linkedin.com/in/jane-doe" },
    );
    expect(r.outcome).toBe("skipped");
  });

  test("conflict: same URL but very different name", () => {
    const r = compareCrossVerification(
      { firstName: "Jane", lastName: "Doe", linkedinUrl: "https://www.linkedin.com/in/jdoe" },
      { firstName: "Robert", lastName: "Smith", linkedinUrl: "https://www.linkedin.com/in/jdoe" },
    );
    expect(r.outcome).toBe("conflict");
  });

  test("match-by-last-name when one side has a first initial only", () => {
    const r = compareCrossVerification(
      { firstName: "J", lastName: "Doe", linkedinUrl: "https://www.linkedin.com/in/j-doe" },
      { firstName: "Jane", lastName: "Doe", linkedinUrl: "https://www.linkedin.com/in/j-doe" },
    );
    expect(r.outcome).toBe("match");
  });
});
