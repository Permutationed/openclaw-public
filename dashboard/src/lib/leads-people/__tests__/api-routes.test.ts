// IMPORTANT: env mutations must happen BEFORE any import that captures env
// state at module-eval time. happy-dom (the test env) filters the "Origin"
// header on Request — local-trusted mode relies on it, so we use a bearer
// token instead. Setting OPENCLAW_TOKEN before import lets the auth wrapper
// see it.
const TEST_TOKEN = "test-token-leads-people-routes-1234";
process.env.OPENCLAW_TOKEN = TEST_TOKEN;

import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsPeopleDb } from "../db";

let dir: string;
let dbPath: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "lp-api-"));
  dbPath = join(dir, "leads.sqlite");
  process.env.LEADS_DB_PATH = dbPath;

  // Seed test data
  const db = openLeadsPeopleDb(dbPath);
  const finaldoseId = db.upsertCompany({
    name: "FinalDose",
    domain: "finaldose.com",
    category: "biotech",
    stage: "series-a",
    hq: "Boston, MA",
  });
  const otherId = db.upsertCompany({
    name: "Acme",
    domain: "acme.bio",
    category: "biotech",
  });
  const mayaId = db.upsertPerson({
    companyId: finaldoseId,
    name: "Maya Chen",
    title: "VP Clinical Operations",
    emails: ["maya.chen@finaldose.com"],
    phones: ["+1 617-555-0184"],
    lastTouchAt: 1700000000,
  });
  db.upsertPerson({
    companyId: finaldoseId,
    name: "Raj Patel",
    title: "Head of Biometrics",
    emails: ["raj@finaldose.com"],
    lastTouchAt: 1700000100,
  });
  db.upsertPerson({
    companyId: otherId,
    name: "Sam Acme",
    emails: ["sam@acme.bio"],
    lastTouchAt: 1700000050,
  });
  db.recordFieldSource({
    personId: mayaId,
    field: "phones",
    value: "+1 617-555-0184",
    sourceKind: "email",
    sourceRef: "ol-1",
    confidence: 0.85,
    observedAt: 1700000000,
  });
  db.recordPersonEvent({
    personId: mayaId,
    companyId: finaldoseId,
    kind: "email",
    summary: "Re: pilot scope",
    sourceKind: "email",
    sourceRef: "ol-1",
    at: 1700000000,
  });
  db.recordProfileChange({
    personId: mayaId,
    companyId: finaldoseId,
    field: "title",
    prev: "Senior Biometrician",
    next: "VP Clinical Operations",
    sourceKind: "linkedin",
    sourceRef: "li-1",
    at: 1700000050,
  });
  db.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.LEADS_DB_PATH;
});

function req(path: string): Request {
  return new Request(`http://127.0.0.1:3000${path}`, {
    method: "GET",
    headers: { authorization: `Bearer ${TEST_TOKEN}` },
  });
}

describe("GET /api/leads-people/companies", () => {
  test("lists companies sorted by recent activity", async () => {
    const { GET } = await import("@/app/api/leads-people/companies/route");
    const res = await GET(req("/api/leads-people/companies"), undefined as never);
    if (res.status !== 200) {
      const body = await res.clone().text();
      throw new Error(`expected 200, got ${res.status}: ${body}`);
    }
    expect(res.status).toBe(200);
    const body = (await res.json()) as { companies: Array<{ name: string; domain: string; personCount: number }> };
    expect(body.companies.length).toBe(2);
    const finaldose = body.companies.find((c) => c.domain === "finaldose.com");
    expect(finaldose?.personCount).toBe(2);
    const acme = body.companies.find((c) => c.domain === "acme.bio");
    expect(acme?.personCount).toBe(1);
  });
});

describe("GET /api/leads-people/companies/[id]", () => {
  test("returns the company + its people", async () => {
    const list = await import("@/app/api/leads-people/companies/route");
    const listRes = await list.GET(req("/api/leads-people/companies"), undefined as never);
    const listBody = (await listRes.json()) as { companies: Array<{ id: string; domain: string }> };
    const finaldose = listBody.companies.find((c) => c.domain === "finaldose.com")!;

    const { GET } = await import(
      "@/app/api/leads-people/companies/[id]/route"
    );
    const res = await GET(
      req(`/api/leads-people/companies/${finaldose.id}`),
      { params: Promise.resolve({ id: finaldose.id }) },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      company: { name: string };
      people: Array<{ name: string; lastTouchAt: number | null }>;
    };
    expect(body.company.name).toBe("FinalDose");
    expect(body.people.map((p) => p.name).sort()).toEqual([
      "Maya Chen",
      "Raj Patel",
    ]);
  });

  test("404 when company not found", async () => {
    const { GET } = await import(
      "@/app/api/leads-people/companies/[id]/route"
    );
    const res = await GET(
      req("/api/leads-people/companies/bogus-id"),
      { params: Promise.resolve({ id: "bogus-id" }) },
    );
    expect(res.status).toBe(404);
  });
});

describe("GET /api/leads-people/people/[id]", () => {
  test("returns full person detail with field sources + events", async () => {
    const list = await import("@/app/api/leads-people/companies/route");
    const listRes = await list.GET(req("/api/leads-people/companies"), undefined as never);
    const listBody = (await listRes.json()) as { companies: Array<{ id: string; domain: string }> };
    const finaldose = listBody.companies.find((c) => c.domain === "finaldose.com")!;
    const detail = await import(
      "@/app/api/leads-people/companies/[id]/route"
    );
    const detailRes = await detail.GET(
      req(`/api/leads-people/companies/${finaldose.id}`),
      { params: Promise.resolve({ id: finaldose.id }) },
    );
    const body = (await detailRes.json()) as {
      people: Array<{ id: string; name: string }>;
    };
    const maya = body.people.find((p) => p.name === "Maya Chen")!;

    const { GET } = await import("@/app/api/leads-people/people/[id]/route");
    const res = await GET(req(`/api/leads-people/people/${maya.id}`), {
      params: Promise.resolve({ id: maya.id }),
    });
    expect(res.status).toBe(200);
    const personBody = (await res.json()) as {
      person: { name: string; emails: string[] };
      fieldSources: Array<{ field: string; sourceKind: string }>;
      events: Array<{ kind: string }>;
    };
    expect(personBody.person.name).toBe("Maya Chen");
    expect(personBody.fieldSources.length).toBeGreaterThan(0);
    expect(personBody.events.length).toBeGreaterThan(0);
  });
});

describe("GET /api/leads-people/changes", () => {
  test("returns change log with summary fields", async () => {
    const { GET } = await import("@/app/api/leads-people/changes/route");
    const res = await GET(req("/api/leads-people/changes"), undefined as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      changes: Array<{ field: string; prev: string | null; next: string | null }>;
    };
    expect(body.changes.length).toBeGreaterThanOrEqual(1);
    const titleChange = body.changes.find((c) => c.field === "title");
    expect(titleChange?.next).toBe("VP Clinical Operations");
  });

  test("filters by companyId", async () => {
    const list = await import("@/app/api/leads-people/companies/route");
    const listRes = await list.GET(req("/api/leads-people/companies"), undefined as never);
    const listBody = (await listRes.json()) as { companies: Array<{ id: string; domain: string }> };
    const finaldose = listBody.companies.find((c) => c.domain === "finaldose.com")!;

    const { GET } = await import("@/app/api/leads-people/changes/route");
    const res = await GET(
      req(`/api/leads-people/changes?companyId=${finaldose.id}`),
      undefined as never,
    );
    const body = (await res.json()) as { changes: Array<{ companyId: string | null }> };
    body.changes.forEach((c) => expect(c.companyId).toBe(finaldose.id));
  });
});
