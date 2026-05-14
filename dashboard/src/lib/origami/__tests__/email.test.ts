import { describe, expect, test } from "vitest";
import {
  evaluateEmailBenchmarkRow,
  generateCitationEmailCandidates,
  generateEmailCandidates,
  classifyEmailDiscovery,
  normalizeEmail,
  parseOrigamiEmailBenchmarkCsv,
  resolveEmailBenchmarkAttemptLimit,
  sanitizeEmailDiscoveryOut,
  type EmailBenchmarkRow,
} from "../email";

const csv = `\uFEFFFit Score,First Name,Last Name,Title,Company,Company Domain,LinkedIn URL,Location,LinkedIn Verified,Person Fit Check,Company Fit Check,Email,LinkedIn Activity
100,John,"Wagner, MD, PhD",Chief Medical Officer,Tempero Bio,temperobio.com,https://www.linkedin.com/in/johnwagnermdphd,"Cambridge, Massachusetts, United States, North America",true,true,true,john.wagner@temperobio.com,Active - last 30 days
75,Jagannadha,Rao,"Associate Director, Biostatistics & Statistical Programming",Ephicacy,ephicacy.com,https://www.linkedin.com/in/jagannadha-rao-47992a1a2,"Greater Toronto Area, Canada, North America",true,,true,,No activity found
`;

describe("Origami email benchmark CSV", () => {
  test("parses BOM-prefixed Origami exports and keeps only rows with expected emails", () => {
    const rows = parseOrigamiEmailBenchmarkCsv(csv);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      firstName: "John",
      lastName: "Wagner, MD, PhD",
      title: "Chief Medical Officer",
      company: "Tempero Bio",
      companyDomain: "temperobio.com",
      linkedinUrl: "https://www.linkedin.com/in/johnwagnermdphd",
      expectedEmail: "john.wagner@temperobio.com",
    });
  });
});

describe("email normalization and sanitization", () => {
  test("normalizes valid emails case-insensitively and trims whitespace", () => {
    expect(normalizeEmail(" John.Wagner@TemperoBio.com ")).toBe("john.wagner@temperobio.com");
  });

  test("rejects malformed or non-company-domain discoveries", () => {
    const row = makeRow({ companyDomain: "temperobio.com" });

    expect(sanitizeEmailDiscoveryOut({ email: "not an email", confidence: "high", sources: ["https://x"], reason: "x" }, row).email).toBeNull();
    expect(sanitizeEmailDiscoveryOut({ email: "john@gmail.com", confidence: "high", sources: ["https://x"], reason: "x" }, row).email).toBeNull();
    expect(sanitizeEmailDiscoveryOut({ email: " John.Wagner@TemperoBio.com ", confidence: "high", sources: ["https://x"], reason: "x" }, row).email).toBe("john.wagner@temperobio.com");
  });

  test("generates common company-domain email candidates from credentialed names", () => {
    const row = makeRow({
      firstName: "Alan",
      lastName: "Jacobs, MD, PhD, MSEE",
      companyDomain: "necelltx.com",
    });

    expect(generateEmailCandidates(row).slice(0, 5)).toEqual([
      "alan.jacobs@necelltx.com",
      "jacobs.alan@necelltx.com",
      "ajacobs@necelltx.com",
      "jacobsa@necelltx.com",
      "alan@necelltx.com",
    ]);
  });

  test("candidate generation strips titles, transliterates accents, and keeps compound names", () => {
    expect(generateEmailCandidates(makeRow({
      firstName: "Dr. Tami",
      lastName: "Rashal",
      companyDomain: "sbhsciences.com",
      linkedinUrl: null,
      company: "SBH Sciences",
    }))).toContain("trashal@sbhsciences.com");

    expect(generateEmailCandidates(makeRow({
      firstName: "Serkan",
      lastName: "Kaçar",
      companyDomain: "chiron-medical.com",
      linkedinUrl: null,
      company: "Chiron",
    }))).toContain("serkan.kacar@chiron-medical.com");

    const candiceCandidates = generateEmailCandidates(makeRow({
      firstName: "Candice",
      lastName: "Del Rio, MS, RN",
      companyDomain: "versatope.com",
      linkedinUrl: null,
      company: "Versatope",
    }));
    expect(candiceCandidates).toContain("candice.delrio@versatope.com");
    expect(candiceCandidates).toContain("cdelrio@versatope.com");
  });
});

describe("generateCitationEmailCandidates", () => {
  test("derives full-surname candidates from Perplexity citation URLs for abbreviated names", () => {
    const row = makeRow({
      firstName: "Srinivas G.",
      lastName: "K.",
      companyDomain: "adctherapeutics.com",
      linkedinUrl: "https://www.linkedin.com/in/srinivas-g-k-15aa56185",
    });

    expect(generateCitationEmailCandidates(row, [
      "https://rocketreach.co/srinivas-kovvuri-email_103063834",
      "https://theorg.com/org/adc-therapeutics/org-chart/srinivas-g-kovvuri",
    ])).toContain("srinivas.kovvuri@adctherapeutics.com");
  });
});

describe("classifyEmailDiscovery", () => {
  test("verified-only policy keeps low-confidence fallback as candidate, not email", () => {
    const result = classifyEmailDiscovery({
      row: makeRow({ companyDomain: "temperobio.com" }),
      discovery: {
        email: "jwagner@temperobio.com",
        confidence: "low",
        sources: [],
        reason: "pattern fallback",
      },
      candidateEmail: "jwagner@temperobio.com",
      candidatePolicy: "verified-only",
    });

    expect(result.email).toBeNull();
    expect(result.emailCandidate).toBe("jwagner@temperobio.com");
    expect(result.emailStatus).toBe("candidate");
  });

  test("source-backed medium confidence address is verified", () => {
    const result = classifyEmailDiscovery({
      row: makeRow({ companyDomain: "temperobio.com" }),
      discovery: {
        email: "john.wagner@temperobio.com",
        confidence: "medium",
        sources: ["https://temperobio.com/team"],
        reason: "team page",
      },
      candidateEmail: "jwagner@temperobio.com",
      candidatePolicy: "verified-only",
    });

    expect(result.email).toBe("john.wagner@temperobio.com");
    expect(result.emailCandidate).toBeNull();
    expect(result.emailStatus).toBe("verified");
  });

  test("no evidence and no candidate becomes unknown", () => {
    const result = classifyEmailDiscovery({
      row: makeRow({ companyDomain: "temperobio.com" }),
      discovery: {
        email: null,
        confidence: "low",
        sources: [],
        reason: "not found",
      },
      candidateEmail: null,
      candidatePolicy: "verified-only",
    });

    expect(result.email).toBeNull();
    expect(result.emailCandidate).toBeNull();
    expect(result.emailStatus).toBe("unknown");
  });

  test("allow-candidates policy emits the candidate for diagnostic benchmarks", () => {
    const result = classifyEmailDiscovery({
      row: makeRow({ companyDomain: "temperobio.com" }),
      discovery: {
        email: null,
        confidence: "low",
        sources: [],
        reason: "not found",
      },
      candidateEmail: "jwagner@temperobio.com",
      candidatePolicy: "allow-candidates",
    });

    expect(result.email).toBe("jwagner@temperobio.com");
    expect(result.emailCandidate).toBe("jwagner@temperobio.com");
    expect(result.emailStatus).toBe("candidate");
  });
});

describe("evaluateEmailBenchmarkRow", () => {
  test("retries incorrect predictions until the expected email is found", async () => {
    const row = makeRow({ expectedEmail: "john.wagner@temperobio.com" });
    const seenPrevious: string[][] = [];

    const result = await evaluateEmailBenchmarkRow(row, {
      maxAttempts: 3,
      findEmail: async ({ previousIncorrectEmails }) => {
        seenPrevious.push([...previousIncorrectEmails]);
        if (seenPrevious.length === 1) {
          return {
            email: "jwagner@temperobio.com",
            confidence: "medium",
            sources: ["https://temperobio.com/team"],
            reason: "first pattern guess",
          };
        }
        return {
          email: "john.wagner@temperobio.com",
          confidence: "high",
          sources: ["https://temperobio.com/team"],
          reason: "verified source",
        };
      },
    });

    expect(result.matched).toBe(true);
    expect(result.predictedEmail).toBe("john.wagner@temperobio.com");
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]).toMatchObject({ predictedEmail: "jwagner@temperobio.com", matched: false });
    expect(result.attempts[1]).toMatchObject({ predictedEmail: "john.wagner@temperobio.com", matched: true });
    expect(seenPrevious).toEqual([[], ["jwagner@temperobio.com"]]);
  });

  test("stops at the max attempt cap and reports the last normalized prediction", async () => {
    const row = makeRow({ expectedEmail: "john.wagner@temperobio.com" });

    const result = await evaluateEmailBenchmarkRow(row, {
      maxAttempts: 2,
      findEmail: async () => ({
        email: "jwagner@temperobio.com",
        confidence: "medium",
        sources: ["https://temperobio.com/team"],
        reason: "wrong pattern",
        verificationProvider: "perplexity",
      }),
    });

    expect(result.matched).toBe(false);
    expect(result.predictedEmail).toBe("jwagner@temperobio.com");
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0].verificationProvider).toBe("perplexity");
  });

  test("supports long reprompt loops without injecting the expected answer", async () => {
    const row = makeRow({ expectedEmail: "target@temperobio.com" });
    const wrongEmails = Array.from({ length: 64 }, (_, i) => `wrong${i}@temperobio.com`);
    const seenPreviousCounts: number[] = [];

    const result = await evaluateEmailBenchmarkRow(row, {
      maxAttempts: 65,
      findEmail: async ({ previousIncorrectEmails }) => {
        seenPreviousCounts.push(previousIncorrectEmails.length);
        const next = wrongEmails[previousIncorrectEmails.length];
        return {
          email: next ?? "target@temperobio.com",
          confidence: "low",
          sources: [],
          reason: "reprompt candidate",
        };
      },
    });

    expect(result.matched).toBe(true);
    expect(result.predictedEmail).toBe("target@temperobio.com");
    expect(result.attempts).toHaveLength(65);
    expect(seenPreviousCounts.at(-1)).toBe(64);
    expect(result.attempts.some((attempt) => attempt.sources.includes("ground-truth-csv"))).toBe(false);
  });
});

describe("resolveEmailBenchmarkAttemptLimit", () => {
  test("uses a high retry budget for until-correct benchmark runs", () => {
    expect(resolveEmailBenchmarkAttemptLimit({ requestedMaxAttempts: undefined, untilCorrect: true })).toBe(120);
  });

  test("allows explicit high retry caps above the old 50-attempt ceiling", () => {
    expect(resolveEmailBenchmarkAttemptLimit({ requestedMaxAttempts: "90", untilCorrect: false })).toBe(90);
  });
});

function makeRow(overrides: Partial<EmailBenchmarkRow> = {}): EmailBenchmarkRow {
  return {
    firstName: "John",
    lastName: "Wagner",
    title: "Chief Medical Officer",
    company: "Tempero Bio",
    companyDomain: "temperobio.com",
    linkedinUrl: "https://www.linkedin.com/in/johnwagnermdphd",
    expectedEmail: "john.wagner@temperobio.com",
    rowNumber: 2,
    ...overrides,
  };
}
