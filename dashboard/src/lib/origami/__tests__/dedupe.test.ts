import { describe, test, expect } from "vitest";
import { dedupeCompanies } from "../dedupe";

describe("dedupeCompanies", () => {
  test("merges identical domains regardless of casing / www / scheme", () => {
    const out = dedupeCompanies([
      { name: "Tempero Bio, Inc.", domain: "https://www.temperobio.com/", whyFit: "primary" },
      { name: "Tempero Bio", domain: "TEMPEROBIO.COM", whyFit: "secondary" },
      { name: "Tempero", domain: "temperobio.com", whyFit: "tertiary" },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].domain).toBe("temperobio.com");
  });

  test("falls back to normalized name when domain is null", () => {
    const out = dedupeCompanies([
      { name: "Acme, Inc.", domain: null, whyFit: "first" },
      { name: "Acme LLC", domain: null, whyFit: "second" },
    ]);
    expect(out).toHaveLength(1);
  });

  test("merges an earlier domainless record into a later domain record with the same name", () => {
    const out = dedupeCompanies([
      { name: "Acme, Inc.", domain: null, whyFit: "first", sources: ["https://1.example"] },
      { name: "Acme LLC", domain: "https://www.acme.com/about", whyFit: "second", sources: ["https://2.example"] },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].domain).toBe("acme.com");
    expect(out[0].whyFit).toBe("first");
    expect(out[0].sources).toEqual(["https://1.example", "https://2.example"]);
  });

  test("does NOT merge different domains even if names look similar", () => {
    const out = dedupeCompanies([
      { name: "Bio Co", domain: "biocomplete.com", whyFit: "" },
      { name: "Bio Co", domain: "bioco.io", whyFit: "" },
    ]);
    expect(out).toHaveLength(2);
  });

  test("preserves first-seen order (FIFO)", () => {
    const out = dedupeCompanies([
      { name: "A", domain: "a.com", whyFit: "" },
      { name: "B", domain: "b.com", whyFit: "" },
      { name: "A2", domain: "a.com", whyFit: "" }, // duplicate of A
      { name: "C", domain: "c.com", whyFit: "" },
    ]);
    expect(out.map((c) => c.domain)).toEqual(["a.com", "b.com", "c.com"]);
  });

  test("keeps the why_fit from the FIRST occurrence", () => {
    const out = dedupeCompanies([
      { name: "A", domain: "a.com", whyFit: "first" },
      { name: "A", domain: "a.com", whyFit: "second" },
    ]);
    expect(out[0].whyFit).toBe("first");
  });

  test("merges sources arrays across duplicates (set union, FIFO order)", () => {
    const out = dedupeCompanies([
      { name: "A", domain: "a.com", whyFit: "", sources: ["https://1.example", "https://2.example"] },
      { name: "A", domain: "a.com", whyFit: "", sources: ["https://2.example", "https://3.example"] },
    ]);
    expect(out[0].sources).toEqual(["https://1.example", "https://2.example", "https://3.example"]);
  });
});
