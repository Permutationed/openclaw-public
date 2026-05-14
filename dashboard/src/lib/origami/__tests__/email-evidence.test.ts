import { describe, expect, test } from "vitest";
import {
  __clearEmailEvidenceProviderCacheForTests,
  buildDefaultEmailEvidenceProviders,
  classifyEmailEvidence,
  findEmailWithEvidenceEngine,
  type EmailEvidenceProvider,
} from "../email-evidence";
import type { EmailEvidence } from "../types";

describe("classifyEmailEvidence", () => {
  test("Hunter valid verifier evidence with score >=80 becomes verified", () => {
    const result = classifyEmailEvidence({
      row: row(),
      candidatePolicy: "verified-only",
      evidence: [
        evidence({
          email: "jane.doe@acme.bio",
          kind: "verifier",
          provider: "hunter",
          verificationStatus: "valid",
          score: 86,
        }),
      ],
    });

    expect(result.email).toBe("jane.doe@acme.bio");
    expect(result.emailCandidate).toBeNull();
    expect(result.emailStatus).toBe("verified");
    expect(result.verificationProvider).toBe("hunter");
  });

  test("Hunter accept_all without independent evidence remains candidate", () => {
    const result = classifyEmailEvidence({
      row: row(),
      candidatePolicy: "verified-only",
      evidence: [
        evidence({
          email: "jane.doe@acme.bio",
          kind: "verifier",
          provider: "hunter",
          verificationStatus: "accept_all",
          score: 95,
        }),
      ],
    });

    expect(result.email).toBeNull();
    expect(result.emailCandidate).toBe("jane.doe@acme.bio");
    expect(result.emailStatus).toBe("candidate");
  });

  test("Perplexity source evidence remains candidate until Hunter verifies it", () => {
    const result = classifyEmailEvidence({
      row: row(),
      candidatePolicy: "verified-only",
      evidence: [
        evidence({
          email: "jane.doe@acme.bio",
          kind: "source",
          provider: "perplexity",
          sources: ["https://acme.bio/team"],
          confidence: "medium",
        }),
      ],
    });

    expect(result.email).toBeNull();
    expect(result.emailCandidate).toBe("jane.doe@acme.bio");
    expect(result.emailStatus).toBe("candidate");
    expect(result.verificationProvider).toBeNull();
  });

  test("model consensus without source or verifier remains candidate", () => {
    const result = classifyEmailEvidence({
      row: row(),
      candidatePolicy: "verified-only",
      evidence: [
        evidence({ email: "jane.doe@acme.bio", kind: "model_vote", provider: "claude", confidence: "high" }),
        evidence({ email: "jane.doe@acme.bio", kind: "model_vote", provider: "openai", confidence: "high" }),
      ],
    });

    expect(result.email).toBeNull();
    expect(result.emailCandidate).toBe("jane.doe@acme.bio");
    expect(result.emailStatus).toBe("candidate");
  });
});

describe("findEmailWithEvidenceEngine", () => {
  test("default provider order uses Perplexity for research and Hunter for verification", () => {
    const providers = buildDefaultEmailEvidenceProviders();

    expect(providers.map((provider) => provider.id)).toEqual([
      "perplexity",
      "hunter",
    ]);
  });

  test("passes Perplexity-discovered emails into Hunter verification", async () => {
    const seen: string[][] = [];
    const perplexity: EmailEvidenceProvider = {
      id: "perplexity",
      isConfigured: () => true,
      findEvidence: async () => ({
        evidence: [evidence({
          email: "jane@acme.bio",
          kind: "source",
          provider: "perplexity",
          sources: ["https://example.com/jane"],
        })],
        usage: { provider: "perplexity", requests: 1, credits: 0, costUsd: 0.01 },
      }),
    };
    const hunter: EmailEvidenceProvider = {
      id: "hunter",
      isConfigured: () => true,
      findEvidence: async ({ candidates }) => {
        seen.push([...candidates]);
        return {
          evidence: [evidence({
            email: "jane@acme.bio",
            kind: "verifier",
            provider: "hunter",
            verificationStatus: "valid",
            score: 91,
          })],
          usage: { provider: "hunter", requests: 1, credits: 1, costUsd: 0 },
        };
      },
    };

    const result = await findEmailWithEvidenceEngine({
      row: row(),
      providers: [perplexity, hunter],
      candidatePolicy: "verified-only",
    });

    expect(seen[0]).toContain("jane@acme.bio");
    expect(result.data.email).toBe("jane@acme.bio");
    expect(result.data.verificationProvider).toBe("hunter");
  });

  test("caps verifier candidates passed to providers", async () => {
    let seenCandidates: string[] = [];
    const provider: EmailEvidenceProvider = {
      id: "hunter",
      isConfigured: () => true,
      findEvidence: async ({ candidates }) => {
        seenCandidates = candidates;
        return { evidence: [], usage: { provider: "hunter", requests: 1, credits: candidates.length, costUsd: 0 } };
      },
    };

    await findEmailWithEvidenceEngine({
      row: row(),
      candidatePolicy: "verified-only",
      budget: { maxVerifierCandidates: 2 },
      providers: [provider],
    });

    expect(seenCandidates).toHaveLength(2);
  });

  test("skips unconfigured providers without failing the lookup", async () => {
    const provider: EmailEvidenceProvider = {
      id: "gemini",
      isConfigured: () => false,
      findEvidence: async () => {
        throw new Error("should not be called");
      },
    };

    const result = await findEmailWithEvidenceEngine({
      row: row(),
      candidatePolicy: "verified-only",
      providers: [provider],
    });

    expect(result.data.email).toBeNull();
    expect(result.data.emailStatus).toBe("candidate");
    expect(result.data.emailCandidate).toBe("jane.doe@acme.bio");
    expect(result.providerCosts).toEqual([]);
  });

  test("caches provider results for the same person, domain, provider, and candidates", async () => {
    __clearEmailEvidenceProviderCacheForTests();
    let calls = 0;
    const provider: EmailEvidenceProvider = {
      id: "hunter",
      isConfigured: () => true,
      findEvidence: async () => {
        calls++;
        return {
          evidence: [evidence({
            email: "jane.doe@acme.bio",
            kind: "verifier",
            provider: "hunter",
            verificationStatus: "valid",
            score: 90,
          })],
          usage: { provider: "hunter", requests: 1, credits: 1, costUsd: 0 },
        };
      },
    };

    await findEmailWithEvidenceEngine({ row: row(), providers: [provider] });
    await findEmailWithEvidenceEngine({ row: row(), providers: [provider] });

    expect(calls).toBe(1);
  });
});

function row() {
  return {
    rowNumber: 1,
    firstName: "Jane",
    lastName: "Doe",
    title: "VP Biostats",
    company: "Acme Bio",
    companyDomain: "acme.bio",
    linkedinUrl: "https://www.linkedin.com/in/jane-doe",
  };
}

function evidence(overrides: Partial<EmailEvidence>): EmailEvidence {
  return {
    email: "jane.doe@acme.bio",
    kind: "source",
    provider: "brave",
    confidence: "high",
    sources: [],
    verificationStatus: "unknown",
    score: null,
    reason: "test",
    raw: null,
    ...overrides,
  };
}
