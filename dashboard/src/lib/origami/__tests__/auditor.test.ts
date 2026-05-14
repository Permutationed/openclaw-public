import { describe, test, expect, vi } from "vitest";
import { createAuditorClient } from "../auditor";

interface CallSpy {
  calls: Array<Parameters<typeof messagesCreate>[0]>;
  mockResult: any;
}

function messagesCreate(_args: any): Promise<any> {
  return Promise.resolve(null);
}

function makeFakeBedrockClient(spy: CallSpy): any {
  return {
    messages: {
      create: vi.fn(async (args: any) => {
        spy.calls.push(args);
        return spy.mockResult;
      }),
    },
  };
}

const exampleRow = {
  id: "p1",
  firstName: "Jane",
  lastName: "Doe",
  title: "VP Biostats",
  linkedinUrl: "https://www.linkedin.com/in/jane-doe",
  linkedinUrlAlt: null,
  companyName: "Acme",
  companyDomain: "acme.com",
  domainVerified: true,
  domainVerifyStatus: 200,
  crossVerifyOutcome: "match",
  researchBullets: [{ text: "Spoke at AAPS", sourceUrl: "https://aaps.example/2025" }],
  sources: ["https://acme.com/team"],
  confidence: "high",
};

describe("auditor.audit", () => {
  test("happy path: parses tool_use input and computes cost", async () => {
    const spy: CallSpy = {
      calls: [],
      mockResult: {
        content: [
          {
            type: "tool_use",
            name: "submit_audit",
            input: {
              results: [
                { id: "p1", trust: 92, verdict: "verified", redFlags: [] },
              ],
            },
          },
        ],
        usage: { input_tokens: 1500, output_tokens: 200 },
      },
    };
    const fake = makeFakeBedrockClient(spy);
    const client = createAuditorClient(fake);

    const out = await client.audit([exampleRow]);
    expect(out.results).toEqual([{ id: "p1", trust: 92, verdict: "verified", redFlags: [] }]);
    expect(out.cost.inputTokens).toBe(1500);
    expect(out.cost.outputTokens).toBe(200);
    // sonnet-4-6 pricing: 1500/M*$3 + 200/M*$15 = $0.0045 + $0.003 = $0.0075
    expect(out.cost.costUsd).toBeCloseTo(0.0075, 6);

    // Verify the call shape: forced tool_choice to submit_audit.
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0].tool_choice).toEqual({ type: "tool", name: "submit_audit" });
    expect(spy.calls[0].tools[0].name).toBe("submit_audit");
  });

  test("empty input — short-circuits to zero-cost", async () => {
    const fake = makeFakeBedrockClient({ calls: [], mockResult: null });
    const client = createAuditorClient(fake);
    const out = await client.audit([]);
    expect(out.results).toEqual([]);
    expect(out.cost.costUsd).toBe(0);
    expect(fake.messages.create).not.toHaveBeenCalled();
  });

  test("model returned no tool_use — throws", async () => {
    const fake = makeFakeBedrockClient({
      calls: [],
      mockResult: { content: [{ type: "text", text: "I refuse." }], usage: { input_tokens: 100, output_tokens: 10 } },
    });
    const client = createAuditorClient(fake);
    await expect(client.audit([exampleRow])).rejects.toThrow(/submit_audit/);
  });

  test("redFlags must surface (auditor flagged a row)", async () => {
    const fake = makeFakeBedrockClient({
      calls: [],
      mockResult: {
        content: [{
          type: "tool_use", name: "submit_audit",
          input: { results: [{ id: "p1", trust: 35, verdict: "unverified", redFlags: ["LinkedIn slug doesn't match name", "no source URL for any research bullet"] }] },
        }],
        usage: { input_tokens: 500, output_tokens: 80 },
      },
    });
    const client = createAuditorClient(fake);
    const out = await client.audit([exampleRow]);
    expect(out.results[0].verdict).toBe("unverified");
    expect(out.results[0].redFlags).toHaveLength(2);
  });
});

describe("auditor.scoreFit", () => {
  test("happy path", async () => {
    const fake = makeFakeBedrockClient({
      calls: [],
      mockResult: {
        content: [{
          type: "tool_use", name: "submit_fit_scores",
          input: { results: [{ id: "p1", score: 95, reason: "perfect role match" }] },
        }],
        usage: { input_tokens: 1500, output_tokens: 600 },
      },
    });
    const client = createAuditorClient(fake);
    const out = await client.scoreFit("VPs of Biostats", [{
      id: "p1", firstName: "Jane", lastName: "Doe", title: "VP",
      companyName: "Acme", whyFit: "match", researchBullets: [], linkedinActivity: null,
    }]);
    expect(out.results).toEqual([{ id: "p1", score: 95, reason: "perfect role match" }]);
    // Haiku 4.5 pricing: 1500/M*$1 + 600/M*$5 = $0.0015 + $0.003 = $0.0045
    expect(out.cost.costUsd).toBeCloseTo(0.0045, 6);
  });
});
