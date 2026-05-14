import { describe, test, expect } from "vitest";
import { buildOrigamiCsv, ORIGAMI_CSV_HEADERS } from "../csv";
import type { Company, Person } from "../types";

const origamiHeaderLine =
  "Fit Score,First Name,Last Name,Title,Company,Company Domain,LinkedIn URL,Location,LinkedIn Verified,Person Fit Check,Company Fit Check,Email,LinkedIn Activity";

const emailVerificationDefaults = {
  emailEvidenceJson: null,
  emailProviderVotesJson: null,
  emailVerificationProvider: null,
} satisfies Pick<Person, "emailEvidenceJson" | "emailProviderVotesJson" | "emailVerificationProvider">;

describe("CSV export schema", () => {
  test("header line matches Origami's exactly (drop-in compatibility)", () => {
    const csv = buildOrigamiCsv({ people: [], companiesById: new Map() });
    expect(csv.split("\n")[0]).toBe(origamiHeaderLine);
  });

  test("ORIGAMI_CSV_HEADERS is the canonical reference", () => {
    expect(ORIGAMI_CSV_HEADERS.join(",")).toBe(origamiHeaderLine);
  });

  test("verified row maps to true/true/true; quarantined hidden by default", () => {
    const company: Company = {
      id: "c1", runId: "r", name: "Tempero Bio", domain: "temperobio.com",
      headcountEstimate: null, whyFit: null, sourcesJson: null,
      domainVerified: true, domainVerifyStatus: 200,
      status: "done", createdAt: 0,
    };
    const verified: Person = {
      id: "p1", runId: "r", companyId: "c1",
      firstName: "John", lastName: "Wagner", title: "Chief Medical Officer",
      linkedinUrl: "https://www.linkedin.com/in/johnwagnermdphd",
      linkedinUrlAlt: null, location: "Cambridge, Massachusetts, United States, North America",
      linkedinActivity: "Active — last 30 days",
      researchJson: null, confidence: "high",
      crossVerified: true, crossVerifyOutcome: "match",
      auditTrust: 92, auditVerdict: "verified", auditRedFlagsJson: null,
      verified: true, fitScore: 100, fitReason: "perfect fit",
      email: "john.wagner@temperobio.com",
      emailCandidate: null,
      emailStatus: "verified",
      emailConfidence: "high",
      emailSourcesJson: JSON.stringify(["https://temperobio.com/team"]),
      emailReason: "team page",
      ...emailVerificationDefaults,
      createdAt: 0,
    };
    const quarantined: Person = { ...verified, id: "p2", verified: false, fitScore: 30, auditVerdict: "unverified", crossVerified: false, crossVerifyOutcome: "missing" };
    const csv = buildOrigamiCsv({
      people: [verified, quarantined],
      companiesById: new Map([[company.id, company]]),
    });
    const lines = csv.trim().split("\n");
    // Header + 1 row only (quarantined hidden).
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("100,John,Wagner");
    expect(lines[1]).toContain("Tempero Bio,temperobio.com");
    expect(lines[1]).toContain("https://www.linkedin.com/in/johnwagnermdphd");
    expect(lines[1]).toContain("true,true,true"); // LinkedIn Verified, Person Fit Check, Company Fit Check
    expect(lines[1]).toContain("Active — last 30 days");
  });

  test("includeQuarantined exposes both rows", () => {
    const company: Company = {
      id: "c1", runId: "r", name: "Acme", domain: "acme.com",
      headcountEstimate: null, whyFit: null, sourcesJson: null,
      domainVerified: false, domainVerifyStatus: 404,
      status: "done", createdAt: 0,
    };
    const p: Person = {
      id: "p1", runId: "r", companyId: "c1",
      firstName: "Jane", lastName: "Doe", title: "VP",
      linkedinUrl: "https://www.linkedin.com/in/jane-doe",
      linkedinUrlAlt: null, location: null, linkedinActivity: null,
      researchJson: null, confidence: "low",
      crossVerified: false, crossVerifyOutcome: "missing",
      auditTrust: 40, auditVerdict: "unverified", auditRedFlagsJson: null,
      verified: false, fitScore: 25, fitReason: "wrong company type",
      email: null,
      emailCandidate: null,
      emailStatus: "unknown",
      emailConfidence: null,
      emailSourcesJson: null,
      emailReason: null,
      ...emailVerificationDefaults,
      createdAt: 0,
    };
    const csv = buildOrigamiCsv({
      people: [p], companiesById: new Map([[company.id, company]]),
      includeQuarantined: true,
    });
    const lines = csv.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("false,false,false");
  });

  test("quotes fields with commas and escapes embedded quotes", () => {
    const company: Company = {
      id: "c1", runId: "r", name: 'Acme "Pro", Inc.', domain: "acme.com",
      headcountEstimate: null, whyFit: null, sourcesJson: null,
      domainVerified: true, domainVerifyStatus: 200,
      status: "done", createdAt: 0,
    };
    const p: Person = {
      id: "p1", runId: "r", companyId: "c1",
      firstName: "Jane", lastName: "Doe", title: "VP, Biostats",
      linkedinUrl: "https://www.linkedin.com/in/jd", linkedinUrlAlt: null,
      location: null, linkedinActivity: null, researchJson: null,
      confidence: "high",
      crossVerified: true, crossVerifyOutcome: "match",
      auditTrust: 80, auditVerdict: "verified", auditRedFlagsJson: null,
      verified: true, fitScore: 80, fitReason: "ok",
      email: null,
      emailCandidate: null,
      emailStatus: "unknown",
      emailConfidence: null,
      emailSourcesJson: null,
      emailReason: null,
      ...emailVerificationDefaults,
      createdAt: 0,
    };
    const csv = buildOrigamiCsv({
      people: [p], companiesById: new Map([[company.id, company]]),
    });
    expect(csv).toContain('"VP, Biostats"');
    expect(csv).toContain('"Acme ""Pro"", Inc."');
  });

  test("candidate and legacy emails are not exported in the Email column", () => {
    const company: Company = {
      id: "c1", runId: "r", name: "Acme", domain: "acme.com",
      headcountEstimate: null, whyFit: null, sourcesJson: null,
      domainVerified: true, domainVerifyStatus: 200,
      status: "done", createdAt: 0,
    };
    const p: Person = {
      id: "p1", runId: "r", companyId: "c1",
      firstName: "Jane", lastName: "Doe", title: "VP",
      linkedinUrl: "https://www.linkedin.com/in/jane-doe",
      linkedinUrlAlt: null, location: null, linkedinActivity: null,
      researchJson: null, confidence: "high",
      crossVerified: true, crossVerifyOutcome: "match",
      auditTrust: 90, auditVerdict: "verified", auditRedFlagsJson: null,
      verified: true, fitScore: 90, fitReason: "ok",
      email: null,
      emailCandidate: "jane.doe@acme.com",
      emailStatus: "candidate",
      emailConfidence: "low",
      emailSourcesJson: null,
      emailReason: "pattern guess",
      ...emailVerificationDefaults,
      createdAt: 0,
    };

    const csv = buildOrigamiCsv({
      people: [p], companiesById: new Map([[company.id, company]]),
    });

    const cells = csv.trim().split("\n")[1].split(",");
    const emailIdx = ORIGAMI_CSV_HEADERS.indexOf("Email");
    expect(cells[emailIdx]).toBe("");
    expect(csv).not.toContain("jane.doe@acme.com");
  });
});
