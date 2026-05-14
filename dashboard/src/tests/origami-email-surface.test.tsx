import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { ResultsTable } from "../app/origami/components/ResultsTable";
import { reduceEvent, type StreamState } from "../app/origami/hooks/useOrigamiStream";
import type { Company, Person } from "../lib/origami/types";

test("origami stream stores enriched email discovery metadata", () => {
  const person = makePerson();
  const state = makeState({ people: [person] });

  const next = reduceEvent(state, {
    type: "person_email_found",
    runId: "r",
    personId: person.id,
    email: null,
    emailCandidate: "jane.doe@acme.com",
    emailStatus: "candidate",
    emailConfidence: "low",
    emailSources: [],
    emailReason: "pattern guess",
    emailEvidence: [{
      email: "jane.doe@acme.com",
      kind: "model_vote",
      provider: "claude",
      confidence: "high",
      sources: [],
      verificationStatus: "unknown",
      score: null,
      reason: "model agreement",
      raw: null,
    }],
    emailProviderVotes: [{
      provider: "claude",
      email: "jane.doe@acme.com",
      status: "candidate",
      score: null,
      reason: "model agreement",
    }],
    emailVerificationProvider: null,
  });

  expect(next.people[0].email).toBeNull();
  expect(next.people[0].emailCandidate).toBe("jane.doe@acme.com");
  expect(next.people[0].emailStatus).toBe("candidate");
  expect(next.people[0].emailReason).toBe("pattern guess");
  expect(next.people[0].emailEvidenceJson).toContain('"provider":"claude"');
  expect(next.people[0].emailProviderVotesJson).toContain('"status":"candidate"');
});

test("origami results table separates verified email, candidate, and evidence provider", () => {
  const company = makeCompany();
  const state = makeState({
    companies: [company],
    people: [
      makePerson({
        companyId: company.id,
        email: null,
        emailCandidate: "jane.doe@acme.com",
        emailStatus: "candidate",
        emailConfidence: "low",
        emailReason: "pattern guess",
        emailVerificationProvider: "hunter",
      }),
    ],
  });

  const { container } = render(<ResultsTable state={state} showQuarantined={false} />);

  expect(container.textContent ?? "").toContain("Candidate");
  expect(container.textContent ?? "").toContain("jane.doe@acme.com");
  expect(container.textContent ?? "").toContain("Evidence hunter");
  const emailCell = container.querySelector('[data-testid="origami-verified-email"]');
  expect(emailCell?.textContent).toBe("—");
});

function makeState(overrides: Partial<StreamState> = {}): StreamState {
  return {
    status: "running",
    runId: "r",
    shards: [],
    companies: [],
    people: [],
    costEvents: [],
    totalCostUsd: 0,
    errors: [],
    durationMs: null,
    verifiedCount: 0,
    quarantinedCount: 0,
    ...overrides,
  };
}

function makeCompany(overrides: Partial<Company> = {}): Company {
  return {
    id: "c1",
    runId: "r",
    name: "Acme",
    domain: "acme.com",
    headcountEstimate: null,
    whyFit: null,
    sourcesJson: null,
    domainVerified: true,
    domainVerifyStatus: 200,
    status: "done",
    createdAt: 0,
    ...overrides,
  };
}

function makePerson(overrides: Partial<Person> = {}): Person {
  return {
    id: "p1",
    runId: "r",
    companyId: "c1",
    firstName: "Jane",
    lastName: "Doe",
    title: "VP",
    linkedinUrl: "https://www.linkedin.com/in/jane-doe",
    linkedinUrlAlt: null,
    location: null,
    linkedinActivity: null,
    researchJson: null,
    confidence: "high",
    crossVerified: true,
    crossVerifyOutcome: "match",
    auditTrust: 90,
    auditVerdict: "verified",
    auditRedFlagsJson: null,
    verified: true,
    fitScore: 90,
    fitReason: "ok",
    email: null,
    emailCandidate: null,
    emailStatus: "unknown",
    emailConfidence: null,
    emailSourcesJson: null,
    emailReason: null,
    emailEvidenceJson: null,
    emailProviderVotesJson: null,
    emailVerificationProvider: null,
    createdAt: 0,
    ...overrides,
  };
}
