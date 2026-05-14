import { describe, test, expect } from "vitest";
import {
  isValidLinkedInUrl,
  isValidDomain,
  normalizeDomain,
  normalizeName,
  parsePerplexityJsonOrThrow,
} from "../validate";

describe("isValidLinkedInUrl — must accept real URLs", () => {
  for (const real of [
    "https://www.linkedin.com/in/alanjacobsmdphd",
    "https://www.linkedin.com/in/john-doe-123abc",
    "https://linkedin.com/in/jane.smith",
    "https://linkedin.com/in/foo_bar",
    "https://www.linkedin.com/in/some-user/",
  ]) {
    test(real, () => expect(isValidLinkedInUrl(real)).toBe(true));
  }
});

describe("isValidLinkedInUrl — must reject 12+ adversarial fakes", () => {
  for (const fake of [
    // Wrong subpath
    "https://www.linkedin.com/company/some-co",
    "https://www.linkedin.com/jobs/view/12345",
    "https://www.linkedin.com/pub/dir/",
    // Non-https
    "http://www.linkedin.com/in/foo",
    "ftp://www.linkedin.com/in/foo",
    // Open redirect / javascript injection
    "javascript:alert(1)",
    "data:text/html,foo",
    // Mid-string linkedin (homograph / typo / fake host)
    "https://evil.com/linkedin.com/in/foo",
    "https://www.linkedin.com.attacker.com/in/foo",
    "https://linkedin.com.evil.example/in/foo",
    // Empty slug
    "https://www.linkedin.com/in/",
    "https://linkedin.com/in",
    // Path traversal
    "https://www.linkedin.com/in/../company/x",
    // Spaces / control chars in slug
    "https://www.linkedin.com/in/has space",
    "https://www.linkedin.com/in/foo\nbar",
    // Trailing query / fragment that introduces ambiguity (we accept clean URLs only)
    "https://www.linkedin.com/in/foo?x=y",
    "https://www.linkedin.com/in/foo#section",
    // Garbage
    "",
    "linkedin.com/in/foo",
    "//linkedin.com/in/foo",
  ]) {
    test(fake || "<empty>", () => expect(isValidLinkedInUrl(fake)).toBe(false));
  }
});

describe("isValidDomain", () => {
  test("accepts simple TLDs", () => {
    expect(isValidDomain("example.com")).toBe(true);
    expect(isValidDomain("foo.io")).toBe(true);
    expect(isValidDomain("trex.bio")).toBe(true);
    expect(isValidDomain("advancell.com.au")).toBe(true);
  });
  test("rejects garbage", () => {
    expect(isValidDomain("")).toBe(false);
    expect(isValidDomain("   ")).toBe(false);
    expect(isValidDomain("not_a_domain")).toBe(false);
    expect(isValidDomain("http://example.com")).toBe(false); // no scheme
    expect(isValidDomain(".com")).toBe(false);
    expect(isValidDomain("example.")).toBe(false);
  });
  test("trailing dot tolerated", () => {
    expect(isValidDomain("example.com.")).toBe(true);
  });
});

describe("normalizeDomain", () => {
  test("lowercases and strips http(s):// prefix and www", () => {
    expect(normalizeDomain("https://www.Example.COM")).toBe("example.com");
    expect(normalizeDomain("http://Foo.io/")).toBe("foo.io");
    expect(normalizeDomain("WWW.Bar.org")).toBe("bar.org");
  });
  test("strips trailing slash and path", () => {
    expect(normalizeDomain("example.com/about")).toBe("example.com");
    expect(normalizeDomain("https://example.com/about/team/")).toBe("example.com");
  });
  test("handles already-normalized", () => {
    expect(normalizeDomain("trex.bio")).toBe("trex.bio");
  });
});

describe("normalizeName", () => {
  test("lowercases, collapses whitespace, strips suffixes", () => {
    expect(normalizeName("Tempero Bio, Inc.")).toBe("tempero bio");
    expect(normalizeName("Therini Bio,    Inc.")).toBe("therini bio");
    expect(normalizeName("Orca Bio")).toBe("orca bio");
    expect(normalizeName("Acme LLC")).toBe("acme");
    expect(normalizeName("Foo Co.")).toBe("foo");
    expect(normalizeName("Foo Corp.")).toBe("foo");
    expect(normalizeName("Foo Corporation")).toBe("foo");
    expect(normalizeName("Foo Ltd")).toBe("foo");
  });
});

describe("parsePerplexityJsonOrThrow", () => {
  test("returns parsed object when JSON is valid", () => {
    const out = parsePerplexityJsonOrThrow<{ a: number }>('{"a": 1}');
    expect(out.a).toBe(1);
  });
  test("strips ```json fences if present (model often wraps)", () => {
    const out = parsePerplexityJsonOrThrow<{ a: number }>("```json\n{\"a\": 2}\n```");
    expect(out.a).toBe(2);
  });
  test("throws on invalid JSON", () => {
    expect(() => parsePerplexityJsonOrThrow("not json at all")).toThrow();
  });
});
