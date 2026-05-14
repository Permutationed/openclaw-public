/**
 * Stream-2 / B#8 — Origami ResultsTable must NOT render a clickable
 * <a href={...}> when person.linkedinUrl fails the LinkedIn allowlist
 * (javascript:, data:, lookalike hosts, etc.). React does not block
 * `javascript:` URLs in href, so we must validate at the boundary.
 */
import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { ResultsTable } from "./ResultsTable";
import type { Person, Company } from "@/lib/origami/types";
import type { StreamState } from "../hooks/useOrigamiStream";

function makePerson(overrides: Partial<Person> = {}): Person {
  return {
    id: "p1",
    runId: "r1",
    companyId: "c1",
    firstName: "Alice",
    lastName: "Smith",
    title: "VP Engineering",
    linkedinUrl: "https://www.linkedin.com/in/alice-smith",
    linkedinUrlAlt: null,
    location: "SF",
    linkedinActivity: "Active — last 30 days",
    researchJson: null,
    confidence: "high",
    crossVerified: true,
    crossVerifyOutcome: "match",
    auditTrust: 90,
    auditVerdict: "verified",
    auditRedFlagsJson: null,
    verified: true,
    fitScore: 85,
    fitReason: "great fit",
    email: "alice@acme.com",
    emailCandidate: null,
    emailStatus: "verified",
    emailConfidence: "high",
    emailSourcesJson: null,
    emailReason: null,
    emailEvidenceJson: null,
    emailProviderVotesJson: null,
    emailVerificationProvider: "hunter",
    createdAt: Date.now(),
    ...overrides,
  };
}

function makeCompany(): Company {
  return {
    id: "c1",
    runId: "r1",
    name: "Acme",
    domain: "acme.com",
    headcountEstimate: 100,
    whyFit: "fits",
    sourcesJson: null,
    domainVerified: true,
    domainVerifyStatus: 200,
    status: "done",
    createdAt: Date.now(),
  };
}

function makeState(people: Person[]): StreamState {
  return {
    status: "done",
    runId: "r1",
    shards: [],
    companies: [makeCompany()],
    people,
    costEvents: [],
    totalCostUsd: 0,
    errors: [],
    durationMs: 1000,
    verifiedCount: people.filter((p) => p.verified).length,
    quarantinedCount: people.filter((p) => !p.verified).length,
  };
}

test("ResultsTable renders linkedin.com anchor for valid URL (B#8 control)", () => {
  const state = makeState([makePerson()]);
  const { container } = render(
    <ResultsTable state={state} showQuarantined={true} />,
  );
  const anchors = Array.from(container.querySelectorAll("a"));
  expect(
    anchors.some(
      (a) =>
        a.getAttribute("href") ===
        "https://www.linkedin.com/in/alice-smith",
    ),
  ).toBe(true);
});

test("ResultsTable refuses javascript: linkedinUrl (B#8)", () => {
  const state = makeState([
    makePerson({ linkedinUrl: "javascript:alert(document.domain)" }),
  ]);
  const { container } = render(
    <ResultsTable state={state} showQuarantined={true} />,
  );
  const anchors = Array.from(container.querySelectorAll("a"));
  expect(
    anchors.some((a) =>
      (a.getAttribute("href") ?? "").startsWith("javascript:"),
    ),
  ).toBe(false);
  // The unsafe value falls back to plain text marked
  // data-linkedin-blocked so operators can audit.
  expect(
    container.querySelectorAll("[data-linkedin-blocked]").length,
  ).toBeGreaterThan(0);
});

test("ResultsTable refuses lookalike host linkedinUrl (B#8)", () => {
  const state = makeState([
    makePerson({ linkedinUrl: "https://linkedin.com.evil.tld/in/x" }),
  ]);
  const { container } = render(
    <ResultsTable state={state} showQuarantined={true} />,
  );
  const anchors = Array.from(container.querySelectorAll("a"));
  expect(
    anchors.some((a) =>
      (a.getAttribute("href") ?? "").includes("evil.tld"),
    ),
  ).toBe(false);
});
