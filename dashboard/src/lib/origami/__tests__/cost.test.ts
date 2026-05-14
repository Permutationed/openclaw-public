import { describe, test, expect } from "vitest";
import { computePerplexityCost, computeBedrockCost } from "../cost";

describe("computePerplexityCost — sonar-pro", () => {
  test("token-only cost (no requests, no searches)", () => {
    // sonar-pro: $3/M input, $15/M output
    const c = computePerplexityCost({
      model: "sonar-pro",
      inputTokens: 1_000_000,
      outputTokens: 0,
      requests: 0,
      searchContext: "high",
      searches: 0,
    });
    expect(c).toBeCloseTo(3.0, 6);
  });

  test("output-only cost", () => {
    const c = computePerplexityCost({
      model: "sonar-pro",
      inputTokens: 0,
      outputTokens: 1_000_000,
      requests: 0,
      searchContext: "high",
      searches: 0,
    });
    expect(c).toBeCloseTo(15.0, 6);
  });

  test("includes per-request fee, varying by search_context_size", () => {
    // Sonar Pro: $6/$10/$14 per 1k requests for low/medium/high.
    const low = computePerplexityCost({
      model: "sonar-pro", inputTokens: 0, outputTokens: 0, requests: 1000,
      searchContext: "low", searches: 0,
    });
    const med = computePerplexityCost({
      model: "sonar-pro", inputTokens: 0, outputTokens: 0, requests: 1000,
      searchContext: "medium", searches: 0,
    });
    const high = computePerplexityCost({
      model: "sonar-pro", inputTokens: 0, outputTokens: 0, requests: 1000,
      searchContext: "high", searches: 0,
    });
    expect(low).toBeCloseTo(6, 6);
    expect(med).toBeCloseTo(10, 6);
    expect(high).toBeCloseTo(14, 6);
  });

  test("realistic single-call: 800 in / 400 out / 1 req @ medium", () => {
    // 800/M*$3 = $0.0024  + 400/M*$15 = $0.006  + 1/1000*$10 = $0.01
    // total = $0.0184
    const c = computePerplexityCost({
      model: "sonar-pro",
      inputTokens: 800,
      outputTokens: 400,
      requests: 1,
      searchContext: "medium",
      searches: 0,
    });
    expect(c).toBeCloseTo(0.0184, 6);
  });
});

describe("computePerplexityCost — sonar-deep-research", () => {
  test("includes per-search fee on top of tokens + requests", () => {
    // Deep research: $2/M input, $8/M output, $5/1k searches.
    const c = computePerplexityCost({
      model: "sonar-deep-research",
      inputTokens: 0,
      outputTokens: 0,
      requests: 0,
      searchContext: "high",
      searches: 1000,
    });
    expect(c).toBeCloseTo(5, 6);
  });

  test("composite: 5k in / 3k out / 1 req / 3 searches (no per-request fee for Deep Research)", () => {
    // 5000/M*$2 = $0.01  +  3000/M*$8 = $0.024  +  3/1000*$5 = $0.015
    // total = $0.049
    const c = computePerplexityCost({
      model: "sonar-deep-research",
      inputTokens: 5000,
      outputTokens: 3000,
      requests: 1,
      searchContext: "high",
      searches: 3,
    });
    expect(c).toBeCloseTo(0.049, 6);
  });
});

describe("computePerplexityCost — guards", () => {
  test("unknown model throws (loud failure beats silent zero)", () => {
    expect(() =>
      computePerplexityCost({
        // @ts-expect-error — testing runtime guard
        model: "sonar-claymation",
        inputTokens: 0, outputTokens: 0, requests: 0, searchContext: "low", searches: 0,
      }),
    ).toThrow();
  });

  test("negative tokens throws", () => {
    expect(() =>
      computePerplexityCost({
        model: "sonar-pro",
        inputTokens: -1, outputTokens: 0, requests: 0, searchContext: "low", searches: 0,
      }),
    ).toThrow();
  });
});

describe("computeBedrockCost — Haiku 4.5", () => {
  test("realistic batch fit-scoring call (1500 in / 600 out)", () => {
    // Haiku 4.5: $1/M input, $5/M output (May 2026 public AWS Bedrock pricing).
    // 1500/M*$1 = $0.0015 + 600/M*$5 = $0.003 → $0.0045
    const c = computeBedrockCost({ model: "haiku-4-5", inputTokens: 1500, outputTokens: 600 });
    expect(c).toBeCloseTo(0.0045, 6);
  });

  test("Sonnet 4.6 audit (5000 in / 800 out)", () => {
    // Sonnet 4.6 public pricing: $3/M input, $15/M output.
    // 5000/M*$3 = $0.015 + 800/M*$15 = $0.012 → $0.027
    const c = computeBedrockCost({ model: "sonnet-4-6", inputTokens: 5000, outputTokens: 800 });
    expect(c).toBeCloseTo(0.027, 6);
  });
});
