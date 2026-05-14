import { describe, test, expect } from "vitest";
import {
  buildPlanPrompt,
  buildCompanyDiscoveryPrompt,
  buildPersonDiscoveryPrompt,
  buildCrossVerifyPrompt,
  buildEmailDiscoveryPrompt,
  buildAuditorPrompt,
  buildFitScoringPrompt,
} from "../prompts";

describe("prompts — structural invariants", () => {
  test("plan prompt mentions JSON-only and the requested shard count", () => {
    const m = buildPlanPrompt({ icp: "VPs of Biostats at biotechs", targetCount: 100, shardCount: 7 });
    expect(m.system).toMatch(/strict JSON only/i);
    expect(m.user).toMatch(/100 leads/);
    expect(m.user).toMatch(/7 parallel shards/);
    expect(m.user).toMatch(/exactly 7 orthogonal/);
  });

  test("C#13: plan prompt asks for both `lens` AND `query` per shard", () => {
    const m = buildPlanPrompt({ icp: "x", targetCount: 10, shardCount: 2 });
    // Both fields must be advertised — the validator requires both.
    expect(m.system).toMatch(/"lens"\s*:\s*string/);
    expect(m.system).toMatch(/"query"\s*:\s*string/);
    expect(m.system).toMatch(/lens.*query.*REQUIRED/i);
  });

  test("company discovery prompt enforces ≥2 sources and JSON-only", () => {
    const m = buildCompanyDiscoveryPrompt({
      lens: "US Northeast Series B-D oncology biotechs",
      roleTargets: ["VP Biostatistics"],
      perShardTarget: 30,
    });
    expect(m.system).toMatch(/at least 2 distinct source URLs/);
    expect(m.system).toMatch(/strict JSON only/i);
    expect(m.system).toMatch(/Do NOT invent domains/i);
    expect(m.user).toMatch(/30 companies/);
  });

  test("person discovery prompt forbids invention and constrains LinkedIn URL", () => {
    const m = buildPersonDiscoveryPrompt({
      companyName: "Tempero Bio",
      domain: "temperobio.com",
      roleTargets: ["VP Biostatistics", "Head of Statistical Programming"],
    });
    expect(m.system).toMatch(/DO NOT INVENT/);
    expect(m.system).toMatch(/canonical: https:\/\/www\.linkedin\.com\/in\/<slug>/);
    expect(m.user).toMatch(/Tempero Bio.*temperobio\.com/);
  });

  test("cross-verify prompt is wholly different in surface wording from person-discovery", () => {
    const a = buildPersonDiscoveryPrompt({
      companyName: "Acme",
      domain: "acme.com",
      roleTargets: ["VP Biostats"],
    });
    const b = buildCrossVerifyPrompt({
      companyName: "Acme",
      domain: "acme.com",
      roleTargets: ["VP Biostats"],
    });
    expect(a.user).not.toBe(b.user);
    expect(a.system).not.toBe(b.system);
    // Cross-verify uses the "Who currently holds the role…" framing.
    expect(b.user).toMatch(/Who currently holds the role/);
    // Person discovery uses the "Find the most senior person…" framing.
    expect(a.user).toMatch(/Find the most senior person/);
  });

  test("production email discovery prompt forbids candidate-as-answer", () => {
    const m = buildEmailDiscoveryPrompt({
      firstName: "John",
      lastName: "Wagner",
      title: "Chief Medical Officer",
      companyName: "Tempero Bio",
      companyDomain: "temperobio.com",
      linkedinUrl: "https://www.linkedin.com/in/johnwagnermdphd",
      previousIncorrectEmails: ["jwagner@temperobio.com"],
      candidatePolicy: "verified-only",
    });

    expect(m.system).toMatch(/strict JSON only/i);
    expect(m.system).toMatch(/Do NOT fabricate an email address outside the supplied person, company domain, and candidate list/i);
    expect(m.system).toMatch(/If you cannot independently verify an exact address, set email=null/i);
    expect(m.system).not.toMatch(/low-confidence prediction, not a verified fact/i);
    expect(m.system).toMatch(/work email address/i);
    expect(m.user).toMatch(/Tempero Bio/);
    expect(m.user).toMatch(/temperobio\.com/);
    expect(m.user).toMatch(/Previous incorrect predictions to avoid/);
  });

  test("benchmark email discovery prompt allows candidate ranking", () => {
    const m = buildEmailDiscoveryPrompt({
      firstName: "John",
      lastName: "Wagner",
      title: "Chief Medical Officer",
      companyName: "Tempero Bio",
      companyDomain: "temperobio.com",
      linkedinUrl: "https://www.linkedin.com/in/johnwagnermdphd",
      candidatePolicy: "allow-candidates",
    });

    expect(m.system).toMatch(/return the single most likely supplied candidate with confidence="low"/i);
    expect(m.system).toMatch(/low-confidence prediction, not a verified fact/i);
  });

  test("email discovery prompt includes targeted searches for abbreviated names", () => {
    const m = buildEmailDiscoveryPrompt({
      firstName: "Srinivas G.",
      lastName: "K.",
      title: "Statistical Programming & Analysis Leader-Hematology, Global Biometrics | Clinical & Medical Affairs",
      companyName: "ADC Therapeutics",
      companyDomain: "adctherapeutics.com",
      linkedinUrl: "https://www.linkedin.com/in/srinivas-g-k-15aa56185",
    });

    expect(m.user).toMatch(/Targeted searches to try/);
    expect(m.user).toMatch(/"Srinivas G K" "ADC Therapeutics"/);
    expect(m.user).toMatch(/"Srinivas" "ADC Therapeutics" "email"/);
    expect(m.user).toMatch(/"Srinivas" "ADC Therapeutics" "PharmaSUG"/);
  });

  test("auditor prompt embeds row JSON and demands { results } shape", () => {
    const m = buildAuditorPrompt({
      rows: [{
        id: "p1", firstName: "Jane", lastName: "Doe", title: "VP",
        linkedinUrl: "https://www.linkedin.com/in/jane-doe", linkedinUrlAlt: null,
        companyName: "Acme", companyDomain: "acme.com",
        domainVerified: true, domainVerifyStatus: 200,
        crossVerifyOutcome: "match",
        researchBullets: [{ text: "Spoke at AAPS 2025", sourceUrl: "https://aaps.example/2025" }],
        sources: ["https://acme.com/about"],
        confidence: "high",
      }],
    });
    expect(m.system).toMatch(/Critical red flags/);
    expect(m.system).toMatch(/verdict='verified' iff trust >= 70/);
    expect(m.user).toMatch(/"id": "p1"/);
    expect(m.user).toMatch(/Return \{ "results": \[\.\.\.\] \} only/);
  });

  test("fit scoring prompt includes ICP and JSON shape", () => {
    const m = buildFitScoringPrompt({
      icp: "VPs of Biostatistics at clinical-stage biotechs",
      rows: [{
        id: "p1", firstName: "Jane", lastName: "Doe", title: "VP Biostats",
        companyName: "Acme", whyFit: "Series C oncology",
        researchBullets: ["spoke at AAPS"], linkedinActivity: "Active — last 30 days",
      }],
    });
    expect(m.system).toMatch(/0-100 scale/);
    expect(m.user).toMatch(/clinical-stage biotechs/);
    expect(m.user).toMatch(/"id": "p1"/);
  });
});
