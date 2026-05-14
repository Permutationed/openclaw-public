import { describe, test, expect, mock, spyOn } from "bun:test";
import { proposeReconciliations } from "../qwen";
import { env } from "@/lib/env";
import type { LambdaChatFn, ReconciliationInput } from "../types";

// C#18: every proposal's evidence ref must point to one of the
// supplied groundTruth refs AND the snippet must be a verbatim
// substring of that source. The default fixture is structured to
// satisfy that contract — tests that want to exercise rejection use
// custom fixtures.
const baseProposal = {
  kind: "correct" as const,
  memoryRef: "x",
  newValue: "y",
  reason: "r",
  evidence: [{ source: "granola" as const, ref: "g1", snippet: "Bob is CEO" }],
  confidence: 0.9,
};

const baseInput: ReconciliationInput = {
  hyperFacts: [{ ref: "hyper://team", text: "Alice is CEO" }],
  hyperOpenQuestions: ["Who owns infra?"],
  groundTruth: [{ source: "granola", ref: "g1", text: "Bob is CEO per transcript" }],
  maxProposals: 10,
};

function makeChat(response: string): { chat: LambdaChatFn; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const chat: LambdaChatFn = mock(async (opts) => {
    calls.push([opts]);
    return response;
  }) as unknown as LambdaChatFn;
  return { chat, calls };
}

describe("proposeReconciliations", () => {
  test("system prompt contains 'reconciliation assistant' and 'JSON array'", async () => {
    const captured: Array<{ role: string; content: string }[]> = [];
    const chat: LambdaChatFn = async (opts) => {
      captured.push(opts.messages);
      return JSON.stringify([baseProposal]);
    };
    await proposeReconciliations(baseInput, { chat });
    const msgs = captured[0];
    const sys = msgs.find((m) => m.role === "system");
    expect(sys?.content).toContain("reconciliation assistant");
    expect(sys?.content).toContain("JSON array");
  });

  test("C#18: user message wraps inputs in untrusted-data fences (not raw JSON.stringify)", async () => {
    const captured: Array<{ role: string; content: string }[]> = [];
    const chat: LambdaChatFn = async (opts) => {
      captured.push(opts.messages);
      return JSON.stringify([baseProposal]);
    };
    await proposeReconciliations(baseInput, { chat });
    const msgs = captured[0];
    const user = msgs.find((m) => m.role === "user");
    expect(user?.content).toContain("=== BEGIN UNTRUSTED HYPER FACTS ===");
    expect(user?.content).toContain("=== END UNTRUSTED HYPER FACTS ===");
    expect(user?.content).toContain("=== BEGIN UNTRUSTED GROUND TRUTH ===");
    expect(user?.content).toContain("=== END UNTRUSTED GROUND TRUTH ===");
    expect(user?.content).toContain("Bob is CEO per transcript");
  });

  test("calls chat with model from env.LAMBDA_MODEL", async () => {
    const capturedModels: string[] = [];
    const chat: LambdaChatFn = async (opts) => {
      capturedModels.push(opts.model);
      return JSON.stringify([baseProposal]);
    };
    await proposeReconciliations(baseInput, { chat });
    expect(capturedModels[0]).toBe(env.LAMBDA_MODEL);
  });

  test("returns parsed proposal array", async () => {
    const { chat } = makeChat(JSON.stringify([baseProposal]));
    const result = await proposeReconciliations(baseInput, { chat });
    expect(result).toHaveLength(1);
    expect(result[0].kind).toBe("correct");
    expect(result[0].memoryRef).toBe("x");
    expect(result[0].confidence).toBe(0.9);
  });

  test("strips ```json fences", async () => {
    const fenced = "```json\n" + JSON.stringify([baseProposal]) + "\n```";
    const { chat } = makeChat(fenced);
    const result = await proposeReconciliations(baseInput, { chat });
    expect(result).toHaveLength(1);
    expect(result[0].memoryRef).toBe("x");
  });

  test("extracts first array from prose-wrapped output", async () => {
    const prose = "Here are the proposals: " + JSON.stringify([baseProposal]) + " end.";
    const { chat } = makeChat(prose);
    const result = await proposeReconciliations(baseInput, { chat });
    expect(result).toHaveLength(1);
    expect(result[0].kind).toBe("correct");
  });

  test("returns [] on parse failure", async () => {
    const { chat } = makeChat("not json at all");
    const result = await proposeReconciliations(baseInput, { chat });
    expect(result).toEqual([]);
  });

  test("slices to maxProposals", async () => {
    const five = Array.from({ length: 5 }, (_, i) => ({
      ...baseProposal,
      memoryRef: `ref-${i}`,
    }));
    const { chat } = makeChat(JSON.stringify(five));
    const result = await proposeReconciliations({ ...baseInput, maxProposals: 2 }, { chat });
    expect(result).toHaveLength(2);
  });

  test("drops proposals with invalid kind", async () => {
    const bad = { ...baseProposal, kind: "unknown" };
    const good = { ...baseProposal, memoryRef: "good" };
    const { chat } = makeChat(JSON.stringify([bad, good]));
    const result = await proposeReconciliations(baseInput, { chat });
    expect(result).toHaveLength(1);
    expect(result[0].memoryRef).toBe("good");
  });

  test("drops proposals with invalid confidence (non-finite)", async () => {
    const bad = { ...baseProposal, confidence: NaN, memoryRef: "bad-nan" };
    const bad2 = { ...baseProposal, confidence: 2, memoryRef: "bad-over" };
    const good = { ...baseProposal, memoryRef: "good" };
    const { chat } = makeChat(JSON.stringify([bad, bad2, good]));
    const result = await proposeReconciliations(baseInput, { chat });
    expect(result).toHaveLength(1);
    expect(result[0].memoryRef).toBe("good");
  });

  test("truncates oversized input and warns", async () => {
    const largeGT = Array.from({ length: 500 }, (_, i) => ({
      source: "granola" as const,
      ref: `g${i}`,
      text: "x".repeat(300),
    }));
    const bigInput: ReconciliationInput = {
      ...baseInput,
      groundTruth: largeGT,
    };

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const capturedPayloads: string[] = [];
    const chat: LambdaChatFn = async (opts) => {
      capturedPayloads.push(opts.messages.find((m) => m.role === "user")?.content ?? "");
      // After truncation only g0 remains, but the snippet "xxx" is a
      // substring of any "x".repeat(300) so the C#18 substring check
      // still admits the proposal — so we can verify truncation
      // independently of evidence rejection.
      return JSON.stringify([
        { ...baseProposal, evidence: [{ source: "granola" as const, ref: "g0", snippet: "xxx" }] },
      ]);
    };

    await proposeReconciliations(bigInput, { chat });

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("truncating"));
    // C#18: the user payload is built via the fenced template, which
    // adds boilerplate (~hundreds of bytes) on top of the truncated
    // JSON content. Allow generous slack — the meaningful invariant is
    // that we don't ship the full 150_000-byte raw input.
    expect(capturedPayloads[0].length).toBeLessThan(60_000);

    warnSpy.mockRestore();
  });

  test("single oversized ground-truth item is truncated without infinite loop", async () => {
    const hugeInput: ReconciliationInput = {
      ...baseInput,
      groundTruth: [{ source: "granola" as const, ref: "g1", text: "x".repeat(100_000) }],
    };

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const capturedPayloads: string[] = [];
    const chat: LambdaChatFn = async (opts) => {
      capturedPayloads.push(opts.messages.find((m) => m.role === "user")?.content ?? "");
      // Match a snippet that exists in the truncated source ("x" repeats).
      return JSON.stringify([
        { ...baseProposal, evidence: [{ source: "granola" as const, ref: "g1", snippet: "xxxxx" }] },
      ]);
    };

    const start = Date.now();
    await proposeReconciliations(hugeInput, { chat });
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(capturedPayloads[0].length).toBeLessThanOrEqual(50_000);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("truncating"));

    warnSpy.mockRestore();
  });

  test("C#18: drops proposal whose evidence ref is not in the supplied groundTruth", async () => {
    const fabricated = {
      ...baseProposal,
      memoryRef: "fab",
      evidence: [{ source: "granola" as const, ref: "fake-source", snippet: "Bob is CEO" }],
    };
    const { chat } = makeChat(JSON.stringify([baseProposal, fabricated]));
    const result = await proposeReconciliations(baseInput, { chat });
    expect(result.map((p) => p.memoryRef)).toEqual(["x"]);
  });

  test("C#18: drops proposal whose snippet is NOT a verbatim substring of the source", async () => {
    const inventedQuote = {
      ...baseProposal,
      memoryRef: "invented",
      evidence: [{ source: "granola" as const, ref: "g1", snippet: "Charlie founded the company" }],
    };
    const { chat } = makeChat(JSON.stringify([baseProposal, inventedQuote]));
    const result = await proposeReconciliations(baseInput, { chat });
    expect(result.map((p) => p.memoryRef)).toEqual(["x"]);
  });

  test("C#18: drops proposal with empty evidence array", async () => {
    const noEvidence = { ...baseProposal, memoryRef: "no-ev", evidence: [] };
    const { chat } = makeChat(JSON.stringify([noEvidence]));
    const result = await proposeReconciliations(baseInput, { chat });
    expect(result).toEqual([]);
  });

  test("two arrays separated by prose returns only the first array", async () => {
    const secondArray = [{ ...baseProposal, memoryRef: "second", kind: "answer" as const }];
    const response = `Here are results: ${JSON.stringify([baseProposal])} and also ${JSON.stringify(secondArray)}`;
    const { chat } = makeChat(response);
    const result = await proposeReconciliations(baseInput, { chat });
    expect(result).toHaveLength(1);
    expect(result[0].memoryRef).toBe("x");
    expect(result[0].kind).toBe("correct");
  });
});

describe("BUG_AUDIT #027: API failure marks ok:false and does NOT advance cursor", () => {
  test("chat throws → proposeReconciliations returns ok:false", async () => {
    const failChat: LambdaChatFn = async () => { throw new Error("Lambda timeout"); };
    const result = await proposeReconciliations(baseInput, { chat: failChat, returnResult: true });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/Lambda timeout/);
    }
  });

  test("chat returns invalid JSON → proposeReconciliations returns ok:false", async () => {
    const badChat: LambdaChatFn = async () => "not json at all {{{{";
    const result = await proposeReconciliations(baseInput, { chat: badChat, returnResult: true });
    expect(result.ok).toBe(false);
  });

  test("chat returns valid JSON → proposeReconciliations returns ok:true with proposals", async () => {
    const { chat } = makeChat(JSON.stringify([baseProposal]));
    const result = await proposeReconciliations(baseInput, { chat, returnResult: true });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.proposals).toHaveLength(1);
    }
  });
});
