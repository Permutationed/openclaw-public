// Pure cost calculator. May 2026 Perplexity + Bedrock pricing.
// Refresh both tables when pricing pages change; the test snapshots will
// fail loudly so we don't silently miscount spend.

import type { SearchContext } from "./types";

export type PerplexityModel = "sonar-pro" | "sonar-deep-research";
export type BedrockModel = "haiku-4-5" | "sonnet-4-6";

const PERPLEXITY_PRICING = {
  "sonar-pro": {
    inputUsdPerM: 3,
    outputUsdPerM: 15,
    requestUsdPer1k: { low: 6, medium: 10, high: 14 },
    searchUsdPer1k: 0,
  },
  "sonar-deep-research": {
    inputUsdPerM: 2,
    outputUsdPerM: 8,
    requestUsdPer1k: { low: 0, medium: 0, high: 0 },
    searchUsdPer1k: 5,
  },
} as const satisfies Record<PerplexityModel, {
  inputUsdPerM: number;
  outputUsdPerM: number;
  requestUsdPer1k: Record<SearchContext, number>;
  searchUsdPer1k: number;
}>;

const BEDROCK_PRICING = {
  "haiku-4-5": { inputUsdPerM: 1, outputUsdPerM: 5 },
  "sonnet-4-6": { inputUsdPerM: 3, outputUsdPerM: 15 },
} as const satisfies Record<BedrockModel, { inputUsdPerM: number; outputUsdPerM: number }>;

export interface PerplexityCostInput {
  model: PerplexityModel;
  inputTokens: number;
  outputTokens: number;
  requests: number;
  searchContext: SearchContext;
  searches: number;
}

export function computePerplexityCost(input: PerplexityCostInput): number {
  const row = PERPLEXITY_PRICING[input.model];
  if (!row) throw new Error(`unknown perplexity model: ${input.model}`);
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === "number" && v < 0) throw new Error(`negative ${k}: ${v}`);
  }
  const tokenCost =
    (input.inputTokens / 1_000_000) * row.inputUsdPerM +
    (input.outputTokens / 1_000_000) * row.outputUsdPerM;
  const requestCost = (input.requests / 1000) * row.requestUsdPer1k[input.searchContext];
  const searchCost = (input.searches / 1000) * row.searchUsdPer1k;
  return tokenCost + requestCost + searchCost;
}

export interface BedrockCostInput {
  model: BedrockModel;
  inputTokens: number;
  outputTokens: number;
}

export function computeBedrockCost(input: BedrockCostInput): number {
  const row = BEDROCK_PRICING[input.model];
  if (!row) throw new Error(`unknown bedrock model: ${input.model}`);
  if (input.inputTokens < 0 || input.outputTokens < 0) {
    throw new Error("negative tokens");
  }
  return (
    (input.inputTokens / 1_000_000) * row.inputUsdPerM +
    (input.outputTokens / 1_000_000) * row.outputUsdPerM
  );
}
