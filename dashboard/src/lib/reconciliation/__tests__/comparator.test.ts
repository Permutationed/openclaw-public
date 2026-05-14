import { describe, test, expect } from "bun:test";
import { compareSources } from "../comparator";
import type { ReconciliationInput, ReconciliationProposal } from "../types";

const baseInput: ReconciliationInput = {
  hyperFacts: [{ ref: "hyper://team", text: "Alice is CEO" }],
  hyperOpenQuestions: ["Who owns infra?"],
  groundTruth: [{ source: "granola", ref: "g1", text: "Bob is CEO per transcript" }],
  maxProposals: 10,
};

function makeProposal(overrides: Partial<ReconciliationProposal> = {}): ReconciliationProposal {
  return {
    kind: "correct",
    memoryRef: "hyper://team",
    newValue: "Bob is CEO",
    reason: "transcript says so",
    evidence: [{ source: "granola", ref: "g1", snippet: "Bob is CEO" }],
    confidence: 0.8,
    ...overrides,
  };
}

function makeProposer(proposals: ReconciliationProposal[]) {
  return async (_input: ReconciliationInput): Promise<ReconciliationProposal[]> => proposals;
}

describe("compareSources", () => {
  test("returns proposals sorted by confidence descending", async () => {
    const proposals = [
      makeProposal({ memoryRef: "hyper://a", confidence: 0.5 }),
      makeProposal({ memoryRef: "hyper://b", confidence: 0.95 }),
      makeProposal({ memoryRef: "hyper://c", confidence: 0.7 }),
    ];
    const result = await compareSources(baseInput, { proposer: makeProposer(proposals) });
    expect(result[0].confidence).toBe(0.95);
    expect(result[1].confidence).toBe(0.7);
    expect(result[2].confidence).toBe(0.5);
  });

  test("drops proposals with empty evidence", async () => {
    const proposals = [
      makeProposal({ memoryRef: "hyper://good" }),
      makeProposal({ memoryRef: "hyper://bad", evidence: [] }),
    ];
    const result = await compareSources(baseInput, { proposer: makeProposer(proposals) });
    expect(result).toHaveLength(1);
    expect(result[0].memoryRef).toBe("hyper://good");
  });

  test("dedupes by (kind, memoryRef, newValue) keeping highest confidence", async () => {
    const proposals = [
      makeProposal({ memoryRef: "hyper://team", newValue: "Bob", confidence: 0.6 }),
      makeProposal({ memoryRef: "hyper://team", newValue: "Bob", confidence: 0.9 }),
      makeProposal({ memoryRef: "hyper://team", newValue: "Bob", confidence: 0.4 }),
    ];
    const result = await compareSources(baseInput, { proposer: makeProposer(proposals) });
    expect(result).toHaveLength(1);
    expect(result[0].confidence).toBe(0.9);
  });

  test("drops proposals with empty memoryRef", async () => {
    const proposals = [
      makeProposal({ memoryRef: "hyper://ok" }),
      makeProposal({ memoryRef: "" }),
    ];
    const result = await compareSources(baseInput, { proposer: makeProposer(proposals) });
    expect(result).toHaveLength(1);
    expect(result[0].memoryRef).toBe("hyper://ok");
  });

  test("honors minConfidence filter", async () => {
    const proposals = [
      makeProposal({ memoryRef: "hyper://a", confidence: 0.9 }),
      makeProposal({ memoryRef: "hyper://b", confidence: 0.3 }),
      makeProposal({ memoryRef: "hyper://c", confidence: 0.75 }),
    ];
    const result = await compareSources(baseInput, {
      proposer: makeProposer(proposals),
      minConfidence: 0.7,
    });
    expect(result).toHaveLength(2);
    expect(result.every((p) => p.confidence >= 0.7)).toBe(true);
  });
});
