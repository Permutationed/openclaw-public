import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOrigamiDb, __resetOrigamiDbForTests } from "../db";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "origami-db-"));
  dbPath = join(dir, "origami.sqlite");
  __resetOrigamiDbForTests();
});
afterEach(() => {
  __resetOrigamiDbForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe("openOrigamiDb", () => {
  test("creates all tables on first open", () => {
    const db = openOrigamiDb(dbPath);
    expect(db.listTables().sort()).toEqual([
      "companies",
      "cost_ledger",
      "people",
      "runs",
      "shards",
    ]);
  });

  test("idempotent — second open is a no-op", () => {
    openOrigamiDb(dbPath);
    __resetOrigamiDbForTests();
    const db2 = openOrigamiDb(dbPath);
    expect(db2.listTables()).toHaveLength(5);
  });
});

describe("Run lifecycle", () => {
  test("create → set plan → set status → query", () => {
    const db = openOrigamiDb(dbPath);
    const r = db.createRun({
      id: "run_1", prompt: "test", targetCount: 30, shardCount: 5, now: 1000,
    });
    expect(r.status).toBe("pending");
    expect(r.totalCostUsd).toBe(0);
    db.setRunPlan("run_1", '{"shards":[]}');
    db.setRunStatus("run_1", "running");
    const updated = db.getRunById("run_1")!;
    expect(updated.status).toBe("running");
    expect(updated.planJson).toBe('{"shards":[]}');
  });
});

describe("End-to-end persistence (run → shards → companies → people → cost)", () => {
  test("populates and reads back consistently", () => {
    const db = openOrigamiDb(dbPath);
    db.createRun({ id: "run_e2e", prompt: "p", targetCount: 50, shardCount: 2, now: 1 });

    db.insertShardRow({ id: "s1", runId: "run_e2e", idx: 0, lens: "lens A", now: 2 });
    db.setShardOutcome("s1", "done", 3, 800);
    db.insertShardRow({ id: "s2", runId: "run_e2e", idx: 1, lens: "lens B", now: 3 });
    const shards = db.listShardsByRun("run_e2e");
    expect(shards).toHaveLength(2);
    expect(shards[0].status).toBe("done");
    expect(shards[1].status).toBe("pending");

    db.insertCompanyRow({
      id: "c1", runId: "run_e2e", name: "Acme Bio", domain: "acme.bio",
      headcountEstimate: 120, whyFit: "matches",
      sources: ["https://a.example", "https://b.example"],
      status: "pending", now: 4,
    });
    db.setCompanyDomainHeadCheck("c1", true, 200);
    db.setCompanyStatus("c1", "done");
    const cs = db.listCompanies("run_e2e");
    expect(cs).toHaveLength(1);
    expect(cs[0].domainVerified).toBe(true);
    expect(cs[0].domainVerifyStatus).toBe(200);
    expect(cs[0].status).toBe("done");

    db.insertPersonRow({
      id: "p1", runId: "run_e2e", companyId: "c1",
      firstName: "Jane", lastName: "Doe", title: "VP Biostats",
      linkedinUrl: "https://www.linkedin.com/in/jane-doe",
      location: "San Francisco Bay Area", linkedinActivity: "Active — last 30 days",
      researchJson: '{"bullets":[]}', confidence: "high", now: 5,
    });
    db.setPersonCrossVerify("p1", "match", null, null);
    db.setPersonAudit("p1", 92, "verified", [], true);
    db.setPersonScore("p1", 95, "perfect fit");
    db.setPersonEmailDiscovery("p1", {
      email: "jane.doe@acme.bio",
      emailCandidate: null,
      emailStatus: "verified",
      emailConfidence: "high",
      emailSources: ["https://acme.bio/team"],
      emailReason: "team page",
      emailEvidence: [{
        email: "jane.doe@acme.bio",
        kind: "source",
        provider: "brave",
        confidence: "high",
        sources: ["https://acme.bio/team"],
        verificationStatus: "unknown",
        score: null,
        reason: "team page",
        raw: null,
      }],
      emailProviderVotes: [{
        provider: "brave",
        email: "jane.doe@acme.bio",
        status: "verified",
        score: null,
        reason: "team page",
      }],
      emailVerificationProvider: "brave",
    });
    const people = db.listPeople("run_e2e");
    expect(people).toHaveLength(1);
    expect(people[0].verified).toBe(true);
    expect(people[0].crossVerifyOutcome).toBe("match");
    expect(people[0].auditTrust).toBe(92);
    expect(people[0].fitScore).toBe(95);
    expect(people[0].email).toBe("jane.doe@acme.bio");
    expect(people[0].emailCandidate).toBeNull();
    expect(people[0].emailStatus).toBe("verified");
    expect(people[0].emailConfidence).toBe("high");
    expect(people[0].emailSourcesJson).toBe(JSON.stringify(["https://acme.bio/team"]));
    expect(people[0].emailReason).toBe("team page");
    expect(people[0].emailEvidenceJson).toContain('"provider":"brave"');
    expect(people[0].emailProviderVotesJson).toContain('"status":"verified"');
    expect(people[0].emailVerificationProvider).toBe("brave");
    expect(db.listVerifiedPeople("run_e2e")).toHaveLength(1);

    db.recordCost({
      id: "co1", runId: "run_e2e", step: "person_discovery",
      provider: "perplexity_sonar_pro", model: "sonar-pro",
      inputTokens: 800, outputTokens: 400, searchQueries: 0,
      costUsd: 0.018, now: 6,
    });
    db.recordCost({
      id: "co2", runId: "run_e2e", step: "fit_scoring",
      provider: "bedrock_haiku", model: "haiku-4-5",
      inputTokens: 1500, outputTokens: 600, searchQueries: 0,
      costUsd: 0.0045, now: 7,
    });
    const costs = db.listCosts("run_e2e");
    expect(costs).toHaveLength(2);

    const r = db.getRunById("run_e2e")!;
    expect(r.totalCostUsd).toBeCloseTo(0.0225, 6);
  });

  test("migrates pre-change emails into legacy candidates and clears verified email", () => {
    const db = openOrigamiDb(dbPath);
    db.createRun({ id: "legacy", prompt: "p", targetCount: 1, shardCount: 1, now: 1 });
    db.insertCompanyRow({
      id: "c1", runId: "legacy", name: "Acme Bio", domain: "acme.bio",
      headcountEstimate: null, whyFit: "",
      sources: ["https://a.example", "https://b.example"],
      status: "pending", now: 2,
    });
    db.insertPersonRow({
      id: "p1", runId: "legacy", companyId: "c1",
      firstName: "Jane", lastName: "Doe", title: "VP",
      linkedinUrl: null, location: null, linkedinActivity: null,
      researchJson: null, confidence: "high", now: 3,
    });
    db.setPersonEmail("p1", "jane.doe@acme.bio");

    __resetOrigamiDbForTests();
    const reopened = openOrigamiDb(dbPath);
    // listPeople takes a runId — the seeded run is "legacy".
    const [person] = reopened.listPeople("legacy");

    // BUG_AUDIT #133 (P3): the migration now PRESERVES the existing
    // email and marks status='verified' instead of clearing it. Pre-fix
    // the column was cleared and status was 'legacy'.
    expect(person.email).toBe("jane.doe@acme.bio");
    expect(person.emailCandidate).toBe("jane.doe@acme.bio");
    expect(person.emailStatus).toBe("verified");
  });

  test("setPersonCrossVerify — conflict path stores both URLs and leaves verified=0", () => {
    const db = openOrigamiDb(dbPath);
    db.createRun({ id: "r", prompt: "", targetCount: 1, shardCount: 1, now: 1 });
    db.insertCompanyRow({ id: "c", runId: "r", name: "n", domain: "d.io", headcountEstimate: null, whyFit: "", sources: ["https://x", "https://y"], status: "pending", now: 2 });
    db.insertPersonRow({
      id: "p", runId: "r", companyId: "c",
      firstName: "A", lastName: "B", title: "T",
      linkedinUrl: "https://www.linkedin.com/in/first",
      location: null, linkedinActivity: null,
      researchJson: null, confidence: "medium", now: 3,
    });
    db.setPersonCrossVerify("p", "conflict", "https://www.linkedin.com/in/second", null);
    const [person] = db.listPeople("r");
    expect(person.linkedinUrl).toBe("https://www.linkedin.com/in/first");
    expect(person.linkedinUrlAlt).toBe("https://www.linkedin.com/in/second");
    expect(person.crossVerified).toBe(false);
    expect(person.crossVerifyOutcome).toBe("conflict");
  });
});
